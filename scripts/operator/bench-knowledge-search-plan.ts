/**
 * Plan capture for the Knowledge search benchmark. Plans are an extra: the
 * timings never depend on them, so a server that cannot log plans makes the
 * benchmark report "no plan" instead of stopping it.
 */
import type postgres from "postgres";

/** Statements faster than this (the per-row visibility helpers) are not logged. */
export const PLAN_MIN_DURATION = "2ms";

/**
 * Makes one dedicated connection log the plan of every statement it runs,
 * nested ones included, as notices. Returns null when it is ready, otherwise
 * why plans are unavailable on this server:
 *  - 58P01: the `auto_explain` library is not installed;
 *  - 42501: the role may not load or configure it (it needs a superuser).
 * Any other failure is a real error and is thrown.
 *
 * `sql` must be a single-connection client: the settings are session-level, so
 * they also cover a transaction that later switches role on that connection.
 */
export async function prepareAutoExplain(
  sql: postgres.Sql,
  library = "auto_explain",
): Promise<string | null> {
  if (!/^[a-z_]+$/u.test(library)) throw new Error(`invalid library name ${library}`);
  try {
    await sql.unsafe(`LOAD '${library}'`);
    await sql.unsafe(`SET auto_explain.log_min_duration='${PLAN_MIN_DURATION}'`);
    await sql.unsafe("SET auto_explain.log_analyze=true");
    await sql.unsafe("SET auto_explain.log_buffers=true");
    await sql.unsafe("SET auto_explain.log_nested_statements=true");
    await sql.unsafe("SET client_min_messages='log'");
    return null;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "58P01") return `the ${library} library is not installed on this PostgreSQL`;
    if (code === "42501")
      return `this connection's role may not load or configure ${library} (it needs a superuser)`;
    throw error;
  }
}

/** True for a notice that carries a logged plan. */
export function isPlanNotice(message: string | undefined): message is string {
  return message?.includes("plan:\n") === true;
}

/**
 * The plan of the search statement among the logged ones, shortened for
 * reading, or null when none was logged (every statement ran faster than
 * `PLAN_MIN_DURATION`, or plan logging was unavailable).
 */
export function selectPlan(notices: readonly string[]): string | null {
  const main = notices.find((plan) => plan.includes("candidate_rows")) ?? notices[0];
  if (!main) return null;
  return (
    main
      .slice(main.indexOf("plan:\n") + 6)
      // The query text repeats the whole function body, and plan nodes the
      // query vector's 3,072 numbers.
      .replace(/^Query Text:[\s\S]*?\n(?=[A-Z][A-Za-z ]+ {2}\(cost=)/u, "")
      .replace(/'\[[-0-9.e,]{200,}\]'/gu, "'[query vector]'")
  );
}

/** The benchmark's JSON line for one captured or missing plan. */
export function planLine(input: {
  entries: number;
  shape: string;
  plan: string | null;
  planFile: string | null;
  unavailable: string | null;
}) {
  if (input.plan === null)
    return {
      entries: input.entries,
      shape: input.shape,
      plannedStatementMs: null,
      planFile: null,
      planUnavailable:
        input.unavailable ??
        `no statement ran for ${PLAN_MIN_DURATION} or longer, so none was logged`,
    };
  const execution = /actual time=[\d.]+\.\.([\d.]+)/u.exec(input.plan);
  return {
    entries: input.entries,
    shape: input.shape,
    plannedStatementMs: execution ? Number(execution[1]) : null,
    planFile: input.planFile,
  };
}
