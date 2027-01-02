#!/usr/bin/env python3
"""Synthetic Knowledge corpus for the ANN prototype (synthetic data, not real embeddings).

Writes binary COPY streams for `vectors` and text COPY for `entries` into files.

Layout: one big organization (account index 0) holding `big_share` of entries over
10 workspaces (85% workspace scope, 10% organization, 5% personal), plus many small
organizations. Each entry has 4 content chunks (1,200 chars, 160 overlap) + 1 title chunk.

Vector model (unit gaussian directions, nearly orthogonal in high dims):
  v = sqrt(.15)*global + sqrt(.15)*topic + sqrt(.15)*subtopic + sqrt(.20)*entry + sqrt(.35)*noise
cos(same entry) ~ .65, cos(same subtopic) ~ .45, cos(same topic) ~ .30, unrelated ~ .15.
"""
import argparse, struct, uuid, io, sys
import numpy as np

p = argparse.ArgumentParser()
p.add_argument("--entries", type=int, required=True)
p.add_argument("--full-dims", type=int, default=0, help="also store full float4 embedding of this many dims")
p.add_argument("--ann-dims", type=int, default=1024)
p.add_argument("--topics", type=int, default=2000)
p.add_argument("--small-accounts", type=int, default=100)
p.add_argument("--big-share", type=float, default=0.9)
p.add_argument("--out", required=True)
p.add_argument("--seed", type=int, default=7)
a = p.parse_args()

rng = np.random.default_rng(a.seed)
D = max(a.full_dims, a.ann_dims)
VOCAB = 30000
letters = np.array(list("abcdefghijklmnopqrstuvwxyz"))
vocab = ["".join(rng.choice(letters, size=rng.integers(4, 10))) for _ in range(VOCAB)]
zipf_p = 1.0 / np.arange(1, VOCAB + 1) ** 1.05
zipf_p /= zipf_p.sum()

def unit(x):
    return x / np.linalg.norm(x, axis=-1, keepdims=True)

g = unit(rng.standard_normal(D)).astype(np.float32)
topics = unit(rng.standard_normal((a.topics, D))).astype(np.float32)
subs = unit(rng.standard_normal((a.topics, 10, D))).astype(np.float32)
np.save(f"{a.out}/global.npy", g); np.save(f"{a.out}/topics.npy", topics); np.save(f"{a.out}/subs.npy", subs)

acc_ids = [uuid.UUID(int=(1 << 120) + i) for i in range(1 + a.small_accounts)]
ws_ids = [uuid.UUID(int=(2 << 120) + i) for i in range(10 * (1 + a.small_accounts))]

HDR = b"PGCOPY\n\xff\r\n\x00" + struct.pack(">ii", 0, 0)
vf = open(f"{a.out}/vectors.bin", "wb"); vf.write(HDR)
ef = open(f"{a.out}/entries.tsv", "w")
meta = open(f"{a.out}/entry_meta.tsv", "w")  # entry_id topic sub account scope ws  (for query generation)

def fld(b):
    return struct.pack(">i", len(b)) + b

def vec_bin(v):
    return struct.pack(">hh", len(v), 0) + v.astype(">f4").tobytes()

def half_bin(v):
    return struct.pack(">hh", len(v), 0) + v.astype(">f2").tobytes()

def text_chunks(entry_words):
    s = " ".join(entry_words)
    out = []; start = 0
    while start < len(s) and len(out) < 4:
        end = min(len(s), start + 1200)
        out.append((start, end, s[start:end]))
        start = end - 160
    return out

n_big = int(a.entries * a.big_share)
B = 2000
eid = 0
for base in range(0, a.entries, B):
    n = min(B, a.entries - base)
    t = rng.integers(0, a.topics, n); s = rng.integers(0, 10, n)
    ev = unit(rng.standard_normal((n, D))).astype(np.float32)
    noise = unit(rng.standard_normal((n, 5, D))).astype(np.float32)
    vecs = (np.sqrt(.15) * g + np.sqrt(.15) * topics[t] + np.sqrt(.15) * subs[t, s] + np.sqrt(.20) * ev)[:, None, :] \
        + np.sqrt(.35) * noise
    vecs = unit(vecs)
    words = rng.choice(VOCAB, size=(n, 760), p=zipf_p)
    for i in range(n):
        k = base + i
        if k < n_big:
            acc = 0; r = rng.random()
            if r < .85: scope, ws, subj = "workspace", ws_ids[rng.integers(0, 10)], ""
            elif r < .95: scope, ws, subj = "organization", None, ""
            else: scope, ws, subj = "personal", None, f"user-{rng.integers(0, 20)}"
        else:
            acc = 1 + (k - n_big) % a.small_accounts
            r = rng.random()
            if r < .9: scope, ws, subj = "workspace", ws_ids[acc * 10], ""
            else: scope, ws, subj = "organization", None, ""
        e = uuid.UUID(int=(3 << 120) + k); rv = uuid.UUID(int=(4 << 120) + k)
        tw, sw = f"topic{t[i]}x", f"sub{t[i]}x{s[i]}"
        ws_words = [vocab[w] for w in words[i]]
        # two topic markers and one subtopic marker in random places
        for mk in (tw, tw, sw):
            ws_words[rng.integers(0, len(ws_words))] = mk
        title = f"{tw} {sw} {vocab[words[i][0]]} note {k}"
        ef.write(f"{acc_ids[acc]}\t{e}\t{rv}\t{scope}\t{ws or chr(92)+'N'}\t{subj or chr(92)+'N'}\t{title}\n")
        meta.write(f"{e}\t{t[i]}\t{s[i]}\t{acc}\t{scope}\t{ws or ''}\n")
        chunks = [("title", 0, len(title), title)] + [("content", st, en, tx) for st, en, tx in text_chunks(ws_words)]
        for ci, (field, st, en, tx) in enumerate(chunks[:5]):
            v = vecs[i, ci]
            ann = unit(v[: a.ann_dims])
            row = [acc_ids[acc].bytes, e.bytes, rv.bytes, struct.pack(">i", ci), field.encode(),
                   struct.pack(">i", st), struct.pack(">i", en), tx.encode()]
            row.append(vec_bin(v[: a.full_dims]) if a.full_dims else None)
            row.append(half_bin(ann))
            vf.write(struct.pack(">h", len(row)))
            for b in row:
                vf.write(struct.pack(">i", -1) if b is None else fld(b))
    print(f"{base + n}/{a.entries}", file=sys.stderr, flush=True)
vf.write(struct.pack(">h", -1)); vf.close(); ef.close(); meta.close()
