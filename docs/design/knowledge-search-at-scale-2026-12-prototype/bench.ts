// Prototype benchmark: current Knowledge search shape vs proposed ANN/GIN shapes.
// Synthetic data (see gen.py). Usage: bun bench.ts <db> <full:0|1> <samples> <shapes,...> [settings]
import { SQL } from "bun";

const [db, fullArg, samplesArg, shapesArg, ...rest] = process.argv.slice(2);
const full = fullArg === "1";
const samples = Number(samplesArg);
const shapes = shapesArg.split(",");
const opts = Object.fromEntries(rest.map((s) => s.split("=")));
const ef = Number(opts.ef ?? 100);
const KC = Number(opts.kc ?? 400); // chunk candidates from HNSW
const KE = Number(opts.ke ?? 100); // entry candidates kept for exact rerank
const FLOOR = Number(opts.floor ?? 0.2);
const KK = Number(opts.kk ?? 200); // keyword entry candidates
const readersArg = (opts.readers ?? "all,ws,small").split(",");
const textKind = opts.text ?? "topic"; // topic | common
const sql = new SQL({ url: `postgres://postgres:x@127.0.0.1:61550/${db}`, max: 1 });

await sql.unsafe(`
CREATE OR REPLACE FUNCTION vis(e entries, ws uuid, subj text) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN ws IS NULL OR e.scope='organization' OR (e.scope='workspace' AND e.scope_workspace_id=ws)
    OR (e.scope='personal' AND e.scope_subject_id=subj);
END $$`);
await sql.unsafe(`set hnsw.ef_search=${ef}`);
await sql.unsafe(`set hnsw.iterative_scan=${opts.iter ?? "relaxed_order"}`);
if (opts.maxscan) await sql.unsafe(`set hnsw.max_scan_tuples=${opts.maxscan}`);
if (opts.seqoff) await sql.unsafe(`set enable_seqscan=off`);

const FULL = full ? "v.embedding" : "v.ann";
const QF = full ? "$4::vector" : "$5::halfvec(1024)";
const PRE = `($2::uuid IS NULL OR e.scope='organization' OR (e.scope='workspace' AND e.scope_workspace_id=$2::uuid)
  OR (e.scope='personal' AND e.scope_subject_id=$3::text))`;
const TQ = `websearch_to_tsquery('simple',$6::text)`;

const Q: Record<string, string> = {
  current_vector: `
WITH c AS MATERIALIZED (SELECT e.* FROM entries e WHERE e.account_id=$1::uuid AND vis(e,$2::uuid,$3::text))
SELECT c.id, s.sim AS score FROM c CROSS JOIN LATERAL (SELECT max(1-(${FULL} <=> ${QF})) sim FROM vectors v
  WHERE v.account_id=c.account_id AND v.entry_id=c.id AND v.revision_id=c.published_revision_id) s
WHERE s.sim>=${FLOOR} ORDER BY s.sim DESC, c.id LIMIT 11`,
  current_hybrid: `
WITH c AS MATERIALIZED (SELECT e.* FROM entries e WHERE e.account_id=$1::uuid AND vis(e,$2::uuid,$3::text))
SELECT c.id, coalesce(lex.score/(1+lex.score),0)+coalesce(sem.sim,0) AS score FROM c
LEFT JOIN LATERAL (SELECT max(ts_rank_cd(s.search_vector,${TQ})) score FROM search s
  WHERE s.account_id=$1::uuid AND s.entry_id=c.id AND s.revision_id=c.published_revision_id) lex ON true
LEFT JOIN LATERAL (SELECT x.km, max(x.sim) OVER () sim FROM (SELECT v.chunk_index, to_tsvector('simple',v.text) @@ ${TQ} km,
    1-(${FULL} <=> ${QF}) sim FROM vectors v
    WHERE v.account_id=$1::uuid AND v.entry_id=c.id AND v.revision_id=c.published_revision_id) x
  ORDER BY x.km DESC, x.sim DESC, x.chunk_index LIMIT 1) sem ON true
WHERE lex.score>0 OR sem.sim>=${FLOOR}
ORDER BY 2 DESC, c.id LIMIT 11`,
  current_keyword: `
WITH c AS MATERIALIZED (SELECT e.* FROM entries e WHERE e.account_id=$1::uuid AND vis(e,$2::uuid,$3::text)
  AND EXISTS(SELECT 1 FROM search s WHERE s.account_id=$1::uuid AND s.entry_id=e.id AND s.revision_id=e.published_revision_id
    AND ts_rank_cd(s.search_vector,${TQ})>0))
SELECT c.id, lex.score/(1+lex.score) AS score FROM c CROSS JOIN LATERAL (SELECT max(ts_rank_cd(s.search_vector,${TQ})) score FROM search s
  WHERE s.account_id=$1::uuid AND s.entry_id=c.id AND s.revision_id=c.published_revision_id) lex
ORDER BY 2 DESC, c.id LIMIT 11`,
  proposed_keyword: `
WITH m AS MATERIALIZED (
  SELECT s.entry_id, s.revision_id, ts_rank_cd(s.search_vector, ${TQ}) r FROM search s
  WHERE s.account_id=$1::uuid AND s.search_vector @@ ${TQ}
), k AS MATERIALIZED (
  SELECT e.id, max(m.r) r FROM m JOIN entries e ON e.account_id=$1::uuid AND e.id=m.entry_id AND e.published_revision_id=m.revision_id
  WHERE ${PRE} AND m.r>0 GROUP BY e.id ORDER BY 2 DESC, 1 LIMIT ${KK}
)
SELECT k.id, k.r/(1+k.r) AS score FROM k JOIN entries e ON e.account_id=$1::uuid AND e.id=k.id
WHERE vis(e,$2::uuid,$3::text) ORDER BY 2 DESC, 1 LIMIT 11`,
  proposed_vector: `
WITH ann AS MATERIALIZED (
  SELECT v.entry_id, v.revision_id, v.ann <=> $5::halfvec(1024) d
  FROM vectors v JOIN entries e ON e.account_id=v.account_id AND e.id=v.entry_id AND e.published_revision_id=v.revision_id
  WHERE v.account_id=$1::uuid AND ${PRE}
  ORDER BY v.ann <=> $5::halfvec(1024) LIMIT ${KC}
), top AS MATERIALIZED (
  SELECT entry_id, revision_id FROM ann GROUP BY 1,2 ORDER BY min(d) LIMIT ${KE}
)
SELECT t.entry_id AS id, s.sim AS score FROM top t JOIN entries e ON e.account_id=$1::uuid AND e.id=t.entry_id
CROSS JOIN LATERAL (SELECT max(1-(${FULL} <=> ${QF})) sim FROM vectors v
  WHERE v.account_id=$1::uuid AND v.entry_id=t.entry_id AND v.revision_id=t.revision_id) s
WHERE vis(e,$2::uuid,$3::text) AND s.sim>=${FLOOR} ORDER BY 2 DESC, 1 LIMIT 11`,
  exact_vector: `
WITH c AS MATERIALIZED (SELECT e.id, e.published_revision_id FROM entries e WHERE e.account_id=$1::uuid AND ${PRE}),
top AS MATERIALIZED (SELECT v.entry_id, v.revision_id FROM c JOIN vectors v ON v.account_id=$1::uuid AND v.entry_id=c.id
  AND v.revision_id=c.published_revision_id GROUP BY 1,2 ORDER BY min(v.ann <=> $5::halfvec(1024)) LIMIT ${KE})
SELECT t.entry_id AS id, s.sim AS score FROM top t JOIN entries e ON e.account_id=$1::uuid AND e.id=t.entry_id
CROSS JOIN LATERAL (SELECT max(1-(${FULL} <=> ${QF})) sim FROM vectors v
  WHERE v.account_id=$1::uuid AND v.entry_id=t.entry_id AND v.revision_id=t.revision_id) s
WHERE vis(e,$2::uuid,$3::text) AND s.sim>=${FLOOR} ORDER BY 2 DESC, 1 LIMIT 11`,
};
const BUDGET = Number(opts.budget ?? 20000);
const ANN = `SELECT entry_id, revision_id FROM ann_entries($1::uuid,$2::uuid,$3::text,$5::halfvec(1024),${KE},${BUDGET},${Number(opts.min ?? 0)})`;
Q.ann_vector = Q.proposed_vector.replace(
  /WITH ann AS MATERIALIZED \([\s\S]*?\), top AS MATERIALIZED \([\s\S]*?LIMIT \d+\n\)/,
  `WITH top AS MATERIALIZED (${ANN})`,
);
// Keyword retrieval with common terms pruned using the planner's own lexeme statistics.
// Superseded: kept only to reproduce the measured "pruned" rows. Production cannot use
// pg_stats (it hides a FORCE-RLS table's rows from the function's owner) and must not
// use any deployment-wide statistic: whether a word is common is decided from the
// entries the reader may read, after every access check. See the design doc,
// "Where word frequencies come from".
const PRUNED_TQ = `(SELECT coalesce(to_tsquery('simple', string_agg(quote_literal(t), ' | ')), ${TQ}) FROM unnest(tsvector_to_array(to_tsvector('simple', $6::text))) t
  WHERE NOT EXISTS (SELECT 1 FROM pg_stats p, unnest(p.most_common_elems::text::text[], p.most_common_elem_freqs) x(w, f)
    WHERE p.schemaname='public' AND p.tablename='search' AND p.attname='search_vector' AND x.w=t AND x.f>${Number(opts.prune ?? 0.02)}))`;
Q.pruned_keyword = Q.proposed_keyword.replace(
  /WITH m AS MATERIALIZED \(\n  SELECT s.entry_id, s.revision_id, ts_rank_cd\(s.search_vector, [^)]*\)\) r FROM search s\n  WHERE s.account_id=\$1::uuid AND s.search_vector @@ [^\n]*\n\)/,
  `WITH tq AS MATERIALIZED (SELECT ${PRUNED_TQ} AS q), m AS MATERIALIZED (\n  SELECT s.entry_id, s.revision_id, ts_rank_cd(s.search_vector, tq.q) r FROM search s, tq\n  WHERE s.account_id=$1::uuid AND s.search_vector @@ tq.q\n)`,
);
const PRM =
  "WITH _p AS (SELECT $1::uuid a,$2::uuid b,$3::text c,$4::vector d,$5::halfvec(1024) f,$6::text g), ";
Q.proposed_hybrid = `
WITH ann AS MATERIALIZED (
  SELECT v.entry_id, v.revision_id, v.ann <=> $5::halfvec(1024) d
  FROM vectors v JOIN entries e ON e.account_id=v.account_id AND e.id=v.entry_id AND e.published_revision_id=v.revision_id
  WHERE v.account_id=$1::uuid AND ${PRE}
  ORDER BY v.ann <=> $5::halfvec(1024) LIMIT ${KC}
), vtop AS MATERIALIZED (
  SELECT entry_id, revision_id FROM ann GROUP BY 1,2 ORDER BY min(d) LIMIT ${KE}
), m AS MATERIALIZED (
  SELECT s.entry_id, s.revision_id, ts_rank_cd(s.search_vector, ${TQ}) r FROM search s
  WHERE s.account_id=$1::uuid AND s.search_vector @@ ${TQ}
), ktop AS MATERIALIZED (
  SELECT e.id AS entry_id, e.published_revision_id AS revision_id FROM m JOIN entries e ON e.account_id=$1::uuid AND e.id=m.entry_id
    AND e.published_revision_id=m.revision_id
  WHERE ${PRE} AND m.r>0 GROUP BY 1,2 ORDER BY max(m.r) DESC, 1 LIMIT ${KK}
), u AS MATERIALIZED (SELECT * FROM vtop UNION SELECT * FROM ktop)
SELECT u.entry_id AS id, coalesce(lex.score/(1+lex.score),0)+coalesce(sem.sim,0) AS score
FROM u JOIN entries e ON e.account_id=$1::uuid AND e.id=u.entry_id
LEFT JOIN LATERAL (SELECT max(ts_rank_cd(s.search_vector,${TQ})) score FROM search s
  WHERE s.account_id=$1::uuid AND s.entry_id=u.entry_id AND s.revision_id=u.revision_id) lex ON true
LEFT JOIN LATERAL (SELECT x.km, max(x.sim) OVER () sim FROM (SELECT v.chunk_index, to_tsvector('simple',v.text) @@ ${TQ} km,
    1-(${FULL} <=> ${QF}) sim FROM vectors v
    WHERE v.account_id=$1::uuid AND v.entry_id=u.entry_id AND v.revision_id=u.revision_id) x
  ORDER BY x.km DESC, x.sim DESC, x.chunk_index LIMIT 1) sem ON true
WHERE vis(e,$2::uuid,$3::text) AND (lex.score>0 OR sem.sim>=${FLOOR})
ORDER BY 2 DESC, 1 LIMIT 11`;

Q.ann_hybrid = Q.proposed_hybrid.replace(
  /WITH ann AS MATERIALIZED \([\s\S]*?\), vtop AS MATERIALIZED \([\s\S]*?LIMIT \d+\n\)/,
  `WITH vtop AS MATERIALIZED (${ANN})`,
);
Q.ann_hybrid_pruned = Q.ann_hybrid.replace(
  /m AS MATERIALIZED \(\n  SELECT s.entry_id, s.revision_id, ts_rank_cd\(s.search_vector, [^)]*\)\) r FROM search s\n  WHERE s.account_id=\$1::uuid AND s.search_vector @@ [^\n]*\n\)/,
  `tq AS MATERIALIZED (SELECT ${PRUNED_TQ} AS q), m AS MATERIALIZED (\n  SELECT s.entry_id, s.revision_id, ts_rank_cd(s.search_vector, tq.q) r FROM search s, tq\n  WHERE s.account_id=$1::uuid AND s.search_vector @@ tq.q\n)`,
);
if (Q.ann_hybrid_pruned === Q.ann_hybrid || Q.pruned_keyword === Q.proposed_keyword)
  throw new Error("prune rewrite failed");
for (const k of Object.keys(Q)) Q[k] = Q[k].replace(/^\s*WITH /, PRM);
const BIG = "00000000-0000-0000-0000-000000000000".replace(/^0/, "0"); // placeholder
const acc = (i: number) => {
  const h = ((1n << 120n) + BigInt(i)).toString(16).padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const wsid = (i: number) => {
  const h = ((2n << 120n) + BigInt(i)).toString(16).padStart(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
void BIG;
const readers: Record<string, [string, string | null, string | null]> = {
  all: [acc(0), null, null],
  ws: [acc(0), wsid(0), "user-0"],
  small: [acc(1), wsid(10), null],
};

let seed = 12345;
const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
const norm = (v: number[]) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
function perturb(v: number[]) {
  const nv = v.map(() => gauss());
  const nn = Math.hypot(...nv);
  return norm(v.map((x, i) => x + (Number(opts.noise ?? 0.8) * nv[i]) / nn));
}
const pct = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

const COMMON: string[] = [];
if (textKind !== "topic") {
  const r = await sql.unsafe(
    `select word from ts_stat('select search_vector from search limit 2000') order by ndoc desc limit 40`,
  );
  for (const x of r) COMMON.push(x.word);
}

for (const rname of readersArg) {
  const [a, ws, subj] = readers[rname];
  const picks = await sql.unsafe(
    `select e.title, ${full ? "v.embedding::text" : "v.ann::text"} AS emb from entries e join vectors v on v.account_id=e.account_id
     and v.entry_id=e.id and v.revision_id=e.published_revision_id and v.chunk_index=1
     where e.account_id=$1::uuid and ($2::uuid is null or e.scope='organization' or (e.scope='workspace' and e.scope_workspace_id=$2::uuid))
     order by md5(e.id::text) limit ${samples}`,
    [a, ws],
  );
  const qs = picks.map((p: any) => {
    const v = perturb(JSON.parse(p.emb));
    const v1024 = norm(v.slice(0, 1024));
    const words = String(p.title).split(" ");
    const text =
      textKind === "common"
        ? `${COMMON[0]} ${COMMON[1]}`
        : textKind === "commonor"
          ? `"${COMMON[0]}" OR "${COMMON[1]}"`
          : // natural-language hybrid query as the app sends it: every term ORed; one rare topic word + 4 common-ish words
            textKind === "nl"
            ? [words[1], COMMON[5], COMMON[12], COMMON[20], COMMON[35]]
                .map((w) => `"${w}"`)
                .join(" OR ")
            : `${words[0]} ${words[1]}`;
    return [a, ws, subj, `[${v.join(",")}]`, `[${v1024.join(",")}]`, text];
  });
  // Truth comes from the current_* shapes; they may run last so exact scans do not evict the HNSW index first.
  const truth: Record<string, string[][]> = {};
  const done: { shape: string; times: number[]; outs: string[][]; counts: number[] }[] = [];
  for (const shape of shapes) {
    const times: number[] = [];
    const outs: string[][] = [];
    const counts: number[] = [];
    for (let i = 0; i < 2; i++) await sql.unsafe(Q[shape], qs[i]); // warmup
    if (opts.explain) {
      const pl = await sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${Q[shape]}`, qs[0]);
      console.log(`--- ${rname} ${shape}`);
      console.log(pl.map((r: any) => r["QUERY PLAN"]).join("\n"));
    }
    for (const params of qs) {
      const t0 = performance.now();
      const rows = await sql.unsafe(Q[shape], params);
      times.push(performance.now() - t0);
      outs.push(rows.slice(0, 10).map((r: any) => r.id));
      counts.push(rows.length);
    }
    if (shape.startsWith("current") || shape === opts.truth) truth[shape.split("_")[1]] = outs;
    done.push({ shape, times, outs, counts });
  }
  for (const { shape, times, outs, counts } of done) {
    const kind = shape.split("_")[1];
    let recall: number | null = null;
    const t = shape.startsWith("current") || shape === opts.truth ? undefined : truth[kind];
    if (t) {
      let hit = 0,
        tot = 0;
      outs.forEach((o, i) => {
        const s = new Set(t[i]);
        tot += t[i].length;
        hit += o.filter((x) => s.has(x)).length;
      });
      recall = tot ? hit / tot : null;
    }
    console.log(
      JSON.stringify({
        db,
        reader: rname,
        shape,
        noise: Number(opts.noise ?? 0.8),
        budget: BUDGET,
        floor: FLOOR,
        ef,
        KC,
        KE,
        KK,
        text: textKind,
        n: times.length,
        p50: +pct(times, 50).toFixed(1),
        p95: +pct(times, 95).toFixed(1),
        recall10: recall === null ? null : +recall.toFixed(3),
        avgRows: +(counts.reduce((x, y) => x + y, 0) / counts.length).toFixed(1),
      }),
    );
  }
}
await sql.close();
