import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient
import companion


class CompressionContract(unittest.TestCase):
    def setUp(self):
        self.token = patch.dict(os.environ, {"HEADROOM_PROXY_TOKEN": "synthetic-test-token", "HEADROOM_PROTECT_RECENT": "1"})
        self.token.start()
        self.addCleanup(self.token.stop)
        self.client = TestClient(companion.app)
        self.headers = {"Authorization": "Bearer synthetic-test-token"}
        self.messages = [{"role": "system", "content": "Keep exactly."},
                         {"role": "user", "content": "source", "name": "fixture"},
                         {"role": "developer", "content": "Keep developer."},
                         {"role": "user", "content": "Latest."}]

    def post(self, messages=None, headers=None):
        return self.client.post("/v1/compress", json={"model": "gpt-4o", "messages": messages or self.messages},
                                headers=self.headers if headers is None else headers)

    def test_authentication_and_unavailable_configuration(self):
        self.assertEqual(self.post(headers={}).status_code, 401)
        self.assertEqual(self.post(headers={"Authorization": "Bearer wrong"}).status_code, 403)
        with patch.dict(os.environ, {"HEADROOM_PROXY_TOKEN": ""}):
            self.assertEqual(self.client.get("/readyz").status_code, 503)
            self.assertEqual(self.post().status_code, 503)

    def test_compression_preserves_metadata_and_protected_messages(self):
        candidate = [dict(item) for item in self.messages]
        candidate[1] = {"role": "user", "content": "short"}
        with patch.object(companion, "compress_messages", return_value=SimpleNamespace(
            messages=candidate, tokens_before=100, tokens_after=60, tokens_saved=40, transforms_applied=["fixture"]
        )):
            result = self.post()
        self.assertEqual(result.status_code, 200)
        data = result.json()
        self.assertEqual(data["messages"][1], {"role": "user", "content": "short", "name": "fixture"})
        self.assertEqual(data["messages"][0], self.messages[0])
        self.assertEqual(data["messages"][-2:], self.messages[-2:])
        self.assertEqual(data["tokens_saved"], 40)

    def test_protected_change_rejected_and_no_savings_preserve_original(self):
        candidate = [dict(item) for item in self.messages]
        candidate[-1]["content"] = "Changed"
        with patch.object(companion, "compress_messages", return_value=SimpleNamespace(
            messages=candidate, tokens_before=100, tokens_after=60, tokens_saved=40, transforms_applied=[]
        )):
            self.assertEqual(self.post().status_code, 503)
        with patch.object(companion, "compress_messages", return_value=SimpleNamespace(
            messages=self.messages, tokens_before=100, tokens_after=100, tokens_saved=0, transforms_applied=[]
        )):
            self.assertTrue(self.post().json()["compression_skipped"])

    def test_body_and_message_limits_and_no_inference(self):
        self.assertEqual(self.post(messages=[{"role": "user", "content": "x" * 262145}]).status_code, 413)
        self.assertEqual(self.client.post("/v1/chat/completions", json={}).status_code, 404)
        self.assertEqual(self.post(messages=[{"role": "user", "content": [{"type": "image_url"}]}]).status_code, 422)

    def test_real_synthetic_compression(self):
        rows = "\n".join(json.dumps({"id": i, "status": "complete", "detail": "Synthetic diagnostic context", "value": i % 7})
                         for i in range(120))
        messages = [{"role": "system", "content": "Preserve this exactly."},
                    {"role": "user", "content": rows},
                    {"role": "assistant", "content": "Received."},
                    {"role": "user", "content": "Summarise the table."}]
        response = self.post(messages=messages)
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertGreater(result["tokens_saved"], 0)
        self.assertEqual(result["messages"][0], messages[0])
        self.assertEqual(result["messages"][-1], messages[-1])


if __name__ == "__main__":
    unittest.main()
