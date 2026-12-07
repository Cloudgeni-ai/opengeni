#!/usr/bin/env python3
"""Prometheus instant-query JSON on stdin → "state=v,kind=v,..." or "none"."""
import json
import sys

try:
    result = json.load(sys.stdin)["data"]["result"]
except Exception:  # noqa: BLE001 - no answer means "unknown", never "drained"
    result = []
parts = []
for r in result:
    label = r["metric"].get("state") or r["metric"].get("kind") or "?"
    parts.append(f"{label}={r['value'][1]}")
print(",".join(parts) or "none")
