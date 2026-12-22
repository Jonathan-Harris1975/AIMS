"""Bounded compression-only HTTP adapter; no provider proxy or inference routes."""
from __future__ import annotations

import asyncio
import copy
import hmac
import json
import logging
import math
import os
import threading

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from headroom import compress as compress_messages

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
_capacity = threading.BoundedSemaphore(1)
_MAX_BODY = 1_500_000
_MAX_CHARS = 262_144
_ROLES = {"system", "developer", "user", "assistant", "tool"}
_MARKERS = ("<<ccr:", "retrieve more: hash=", "headroom_retrieve")
log = logging.getLogger("headroom.companion")


def _token():
    value = os.getenv("HEADROOM_PROXY_TOKEN", "").strip()
    return value if value and not value.startswith("{{") else ""


def _authenticate(request):
    expected = _token()
    if not expected:
        raise HTTPException(503, "Compression authentication is not configured")
    scheme, _, provided = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not provided:
        raise HTTPException(401, "Bearer token required")
    if not hmac.compare_digest(provided.encode(), expected.encode()):
        raise HTTPException(403, "Invalid compression token")


@app.get("/readyz")
@app.get("/health")
def ready():
    return JSONResponse(
        {"service": "headroom-proxy", "ready": bool(_token())},
        status_code=200 if _token() else 503,
        headers={"Cache-Control": "no-store"},
    )


def _skipped(messages, reason, before=0):
    return {"messages": messages, "compression_skipped": True, "skip_reason": reason,
            "tokens_before": before, "tokens_after": before, "tokens_saved": 0,
            "compression_ratio": 1, "transforms_applied": []}


def _options():
    ratio = float(os.getenv("HEADROOM_TARGET_RATIO", "0.70"))
    recent = int(os.getenv("HEADROOM_PROTECT_RECENT", "1"))
    minimum = int(os.getenv("HEADROOM_MIN_TOKENS", "250"))
    if not math.isfinite(ratio) or not 0.05 <= ratio <= 1 or not 1 <= recent <= 64 or minimum < 1:
        raise ValueError("Invalid compression settings")
    return ratio, recent, minimum


def _compress(messages, model):
    if not _capacity.acquire(blocking=False):
        raise HTTPException(503, "Compression capacity is busy")
    try:
        ratio, recent, minimum = _options()
        # Preserve text-part arrays unchanged rather than flattening metadata.
        if any(not isinstance(item["content"], str) for item in messages):
            return _skipped(messages, "structured-text")
        result = compress_messages(
            copy.deepcopy(messages), model=model,
            compress_user_messages=os.getenv("HEADROOM_COMPRESS_USER_MESSAGES", "true").lower() == "true",
            compress_system_messages=False, target_ratio=ratio, protect_recent=recent,
            protect_analysis_context=True, min_tokens_to_compress=minimum, kompress_model="disabled",
        )
        candidate = result.messages
        if not isinstance(candidate, list) or len(candidate) != len(messages):
            raise ValueError("Invalid compression result")
        for index, (original, transformed) in enumerate(zip(messages, candidate)):
            if not isinstance(transformed, dict) or transformed.get("role") != original["role"]:
                raise ValueError("Compression changed message shape")
            content = transformed.get("content")
            if not isinstance(content, str):
                raise ValueError("Compression changed content shape")
            if (original["role"] in {"system", "developer"} or index >= len(messages) - recent):
                if content != original["content"]:
                    raise ValueError("Compression changed protected content")
            if any(marker in content.lower() for marker in _MARKERS):
                return _skipped(messages, "retrieval-marker")
        before, after, saved = result.tokens_before, result.tokens_after, result.tokens_saved
        if not all(type(n) is int for n in (before, after, saved)) or not 0 <= after <= before:
            raise ValueError("Invalid compression metrics")
        output = [{**original, "content": transformed["content"]} for original, transformed in zip(messages, candidate)]
        if not (saved > 0 and before - after == saved and output != messages):
            return _skipped(messages, "no-verified-saving", before)
        log.info("Compression verified: tokens_before=%d tokens_after=%d tokens_saved=%d", before, after, saved)
        return {"messages": output, "compression_skipped": False, "skip_reason": None,
                "tokens_before": before, "tokens_after": after, "tokens_saved": saved,
                "compression_ratio": after / before, "transforms_applied": [str(x) for x in result.transforms_applied]}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "Compression failed safely") from None
    finally:
        _capacity.release()


def _text_length(content):
    if isinstance(content, str):
        return len(content)
    if not isinstance(content, list):
        raise ValueError("Text content required")
    total = 0
    for part in content:
        if isinstance(part, str):
            total += len(part)
        elif isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str):
            total += len(part["text"])
        else:
            raise ValueError("Text content required")
    return total


@app.post("/v1/compress")
async def compress(request: Request):
    _authenticate(request)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_BODY:
            raise HTTPException(413, "Compression request is too large")
        body.extend(chunk)
    try:
        payload = json.loads(body)
        messages, model = payload["messages"], payload["model"]
        if not isinstance(model, str) or not 1 <= len(model) <= 200 or not isinstance(messages, list) or not 1 <= len(messages) <= 64:
            raise ValueError("Invalid message/model shape")
        if any(not isinstance(item, dict) or item.get("role") not in _ROLES for item in messages):
            raise ValueError("Invalid message role")
        if sum(_text_length(item["content"]) for item in messages) > _MAX_CHARS:
            raise HTTPException(413, "Compression context is too large")
    except (ValueError, TypeError, KeyError, RecursionError):
        raise HTTPException(422, "Invalid compression request") from None
    # Server settings control protection and optional network/ML features.
    outcome = await asyncio.to_thread(_compress, messages, model)
    return JSONResponse(outcome, headers={"Cache-Control": "no-store"})
