#!/usr/bin/env python3
"""Driver for realmodel/check.sh (stdlib only). Never prints the API key."""
import json, os, time, urllib.request, urllib.error, uuid
from datetime import datetime

BASE = os.environ["RM_BASE"]
TOKEN = os.environ["OPENGENI_ACCESS_KEY"]
MODE = os.environ.get("RM_MODE", "run")
STATE = os.environ["RM_STATE"]
NS = uuid.UUID("6f1d5e8a-3c2b-4a9e-9d7f-2b1c0e4a5d6f")


def api(method, path, body=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"authorization": f"Bearer {TOKEN}", "content-type": "application/json"})
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None), (time.time() - t) * 1000
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw), (time.time() - t) * 1000
        except ValueError:
            return e.code, {"error": raw[:300].decode(errors="replace")}, (time.time() - t) * 1000


def state():
    try:
        return json.load(open(STATE))
    except FileNotFoundError:
        return {}


def workspace():
    st, me, _ = api("GET", "/v1/access/me")
    assert st == 200, (st, me)
    ws = me.get("defaultWorkspaceId") or me.get("workspaceId") or (me.get("workspace") or {}).get("id") or ((me.get("workspaces") or [{}])[0]).get("id")
    assert ws, f"no workspace in /v1/access/me (keys: {sorted(me)})"
    return ws


PROVIDERS = {
    # provider: (connection domain, credential role, custom-model route, model id prefix)
    "anthropic": ("api.anthropic.com", "anthropic", "model-providers/anthropic/custom-models", "workspace-anthropic/"),
    "openrouter": ("openrouter.ai", "openrouter", "openrouter-custom-models", "workspace-openrouter/"),
    "gateway": ("ai-gateway.vercel.sh", "vercel_ai_gateway", "gateway-custom-models", "workspace-gateway/"),
}
PROVIDER = os.environ.get("RM_PROVIDER", "anthropic")


def ensure_model(ws):
    s = state()
    if s.get("connectionId") and s.get("workspaceId") == ws and s.get("provider") == PROVIDER:
        return s
    assert not s.get("connectionId"), f"another connection is recorded ({s.get('provider')}); run realmodel/check.sh revoke first"
    domain, role, route, _ = PROVIDERS[PROVIDER]
    key = os.environ.get("PROVIDER_API_KEY", "")
    assert key and "secret:" not in key, "PROVIDER_API_KEY is required (pass it by secret reference)"
    st, conn, _ = api("POST", f"/v1/workspaces/{ws}/connections", {
        "providerDomain": domain, "kind": "api_key", "ownership": "workspace",
        "credential": {"apiKey": key}, "metadata": {"credentialRole": role},
        "label": "pgorch load-test real-model check", "operationId": str(uuid.uuid4())})
    assert st in (200, 201), f"connect {PROVIDER}: {st} {json.dumps(conn)[:300]}"
    cid = conn.get("id") or (conn.get("connection") or {}).get("id")
    s = {"workspaceId": ws, "connectionId": cid, "provider": PROVIDER}
    json.dump(s, open(STATE, "w"))
    st, m, _ = api("POST", f"/v1/workspaces/{ws}/{route}", {"upstreamModelId": os.environ["RM_MODEL"], "operationId": str(uuid.uuid4())})
    assert st in (200, 201, 409), f"custom model: {st} {json.dumps(m)[:300]}"
    print(f"connected a workspace {PROVIDER} key (connection {cid}) and model {os.environ['RM_MODEL']}")
    return s


def ts(e):
    v = e.get("occurredAt") or e.get("createdAt")
    return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp() * 1000 if v else None


TERMINAL = ("turn.completed", "turn.failed", "turn.cancelled")


def wait_turn(ws, sid, after, deadline_s=300):
    """Poll events until a terminal turn event; returns (events, last seq)."""
    seen, last, end = [], after, time.time() + deadline_s
    while time.time() < end:
        st, r, _ = api("GET", f"/v1/workspaces/{ws}/sessions/{sid}/events?after={last}&limit=200")
        page = (r if isinstance(r, list) else (r or {}).get("events", [])) if st == 200 else []
        for e in page:
            seen.append(e)
            last = max(last, int(e.get("seq") or e.get("sequence") or last))
        if any(e.get("type") in TERMINAL for e in seen):
            return seen, last
        time.sleep(0.25)
    return seen, last


def run():
    ws = workspace()
    ensure_model(ws)
    model = PROVIDERS[PROVIDER][3] + os.environ["RM_MODEL"]
    prompts = ["Reply with exactly one word: ready.", "What is 17 + 25? Reply with the number only.",
               "Name one primary colour. One word.", "Reply with the word done."]
    out = os.environ["RM_OUT"]
    rows, types = [], set()
    send = time.time() * 1000
    body = {"sandboxBackend": "none", "model": model, "reasoningEffort": os.environ["RM_EFFORT"],
            "metadata": {"loadRun": os.environ["RM_NAME"]}, "initialMessage": prompts[0]}
    if int(os.environ.get("RM_CAP") or 0) > 0:  # needs usage limits enabled on the server
        body["usageLimitMicros"] = int(os.environ["RM_CAP"])
    st, s, ms = api("POST", f"/v1/workspaces/{ws}/sessions", body)
    assert st in (200, 201, 202), f"create session: {st} {json.dumps(s)[:400]}"
    sid = s["id"]
    open(os.path.join(out, "sessions.txt"), "w").write(sid)
    last = 0
    for i in range(int(os.environ["RM_TURNS"])):
        if i > 0:
            send = time.time() * 1000
            st, r, ms = api("POST", f"/v1/workspaces/{ws}/sessions/{sid}/events",
                            {"type": "user.message", "clientEventId": f"{os.environ['RM_NAME']}-{sid}-{i}", "payload": {"text": prompts[i % len(prompts)]}})
            assert st < 300, f"send: {st} {json.dumps(r)[:300]}"
        evs, last = wait_turn(ws, sid, last)
        types |= {e.get("type") for e in evs}
        msg = next((ts(e) for e in evs if e.get("type") == "user.message"), None)
        started = next((ts(e) for e in evs if e.get("type") == "turn.started"), None)
        first_out = next((ts(e) for e in evs if (e.get("type") or "").startswith(("assistant", "agent.message", "message.delta", "output"))), None)
        term = next((e for e in evs if e.get("type") in TERMINAL), {})
        rows.append({"turn": i + 1, "outcome": term.get("type"), "apiMs": round(ms),
                     "dispatchMs": round(started - msg) if started and msg else None,
                     "firstOutputMs": round(first_out - send) if first_out else None,
                     "turnMs": round(ts(term) - started) if term and started else None})
        print(json.dumps(rows[-1]))
    time.sleep(3)
    st, sess, _ = api("GET", f"/v1/workspaces/{ws}/sessions/{sid}")
    usage = {k: v for k, v in (sess or {}).items() if any(w in k.lower() for w in ("usage", "cost", "micros", "spend"))}
    json.dump({"session": sid, "model": model, "effort": os.environ["RM_EFFORT"], "turns": rows, "usage": usage,
               "eventTypes": sorted(t for t in types if t)}, open(os.path.join(out, "realmodel.json"), "w"), indent=2)
    print("usage:", json.dumps(usage)[:600])


def revoke():
    s = state()
    if not s.get("connectionId"):
        print("no connection recorded")
        return
    st, _, _ = api("DELETE", f"/v1/workspaces/{s['workspaceId']}/connections/{s['connectionId']}")
    print(f"revoke connection {s['connectionId']}: {st}")
    if st < 300 or st == 404:
        os.remove(STATE)


revoke() if MODE == "revoke" else run()
