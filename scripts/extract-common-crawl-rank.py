#!/usr/bin/env python3
"""Extract only the approved council panel from a complete Common Crawl rank archive."""
import argparse
import gzip
import hashlib
import json
import os
import re
import tempfile
from datetime import date, datetime, timezone
from math import isfinite
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HEADER = b"#harmonicc_pos\t#harmonicc_val\t#pr_pos\t#pr_val\t#host_rev\t#n_hosts"
RELEASE_PATTERN = r"cc-main-[0-9]{4}(?:-(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)){3}"


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def extract(path, domains):
    targets = {".".join(reversed(domain.split("."))).encode("ascii"): domain for domain in domains}
    records = {}
    count = 0
    with gzip.open(path, "rb") as data:
        if data.readline(1024).rstrip(b"\r\n") != HEADER:
            raise ValueError("unexpected Common Crawl rank header")
        for line in data:
            count += 1
            # Nodes are ordered by harmonic centrality; only selected rows need
            # to be decoded/parsed. Reading to EOF checks the gzip trailer.
            fields = line.rstrip(b"\r\n").rsplit(b"\t", 2)
            if len(fields) != 3 or len(line) > 2048:
                raise ValueError("unexpected Common Crawl rank row")
            domain = targets.get(fields[1])
            if domain is None:
                continue
            if domain in records:
                raise ValueError("duplicate tracked domain")
            harmonic, _, rank, score = fields[0].split(b"\t")
            score = float(score)
            rank, harmonic = int(rank), int(harmonic)
            if min(rank, harmonic) < 1 or not isfinite(score) or not 0 < score <= 1:
                raise ValueError("invalid tracked PageRank")
            records[domain] = {"state": "observed", "pageRankPosition": rank,
                               "pageRank": score, "harmonicPosition": harmonic}
    return count, records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--release", required=True)
    parser.add_argument("--published", required=True, type=date.fromisoformat)
    parser.add_argument("--bytes", required=True, type=int)
    parser.add_argument("--nodes", required=True, type=int)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if not re.fullmatch(RELEASE_PATTERN, args.release) or not 0 < args.bytes <= 4_000_000_000:
        parser.error("invalid release or compressed byte count")
    if not 0 < args.nodes <= 250_000_000 or args.archive.stat().st_size != args.bytes:
        parser.error("invalid node or compressed byte count")
    if args.published > date.today():
        parser.error("the published date cannot be in the future")
    panel = json.loads((ROOT / "config/common-crawl-rank-panel.json").read_text())
    count, records = extract(args.archive, panel["domains"])
    if count != args.nodes or any(max(row["pageRankPosition"], row["harmonicPosition"]) > count for row in records.values()):
        raise ValueError("official snapshot node count does not match")
    result = {
        "schemaVersion": "common-crawl-domain-rank/v1",
        "panelVersion": panel["version"],
        "release": args.release,
        "publishedDate": args.published.isoformat(),
        "extractedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "compressedBytes": args.bytes,
        "archiveSha256": sha256(args.archive),
        "nodes": count,
        "rows": [{"domain": domain, **records.get(domain, {"state": "not_observed"})}
                 for domain in panel["domains"]],
    }
    with tempfile.NamedTemporaryFile(mode="w", dir=args.output.parent, delete=False) as handle:
        temp = Path(handle.name)
        json.dump(result, handle, indent=2, allow_nan=False)
        handle.write("\n")
    try:
        os.replace(temp, args.output)
    finally:
        temp.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
