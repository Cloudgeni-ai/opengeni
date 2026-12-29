import type { Observability } from "./observability";
import { recordObserverFailure } from "./values";

/**
 * Closed set of organization-tenancy compatibility lanes (the tenancy
 * migration's validate phase; see `docs/organization-tenancy.md`).
 *
 * Each entry names one legacy behaviour a live request can still take today.
 * The metric built from them is deliberately a COUNTER of lane USES, and it
 * measures exactly one thing: **is this lane still being exercised?** That is
 * the question the tenancy cutover gate ("zero incompatible writers") actually
 * asks, and it is answerable.
 *
 * It is emphatically NOT a burndown of unmigrated rows, and must never be
 * relabelled as one. Every one of these lanes is still *open*: the live write
 * paths keep producing rows in it, so no row-count predicate over any of them
 * can reach zero and a backlog gauge would read as a permanent, untruthful
 * unmigrated backlog. `docs/organization-tenancy.md` records, per lane, why -
 * including the lanes deliberately left uninstrumented because no truthful
 * signal exists for them yet.
 *
 * The recorded value is the lane name and nothing else. No organization,
 * workspace, session, subject, connection, or resource identity, and no
 * credential, name, or content, may ever become a label here.
 */
export const TENANCY_COMPATIBILITY_LANES = [
  /**
   * A NEW persistable `/workspace` mutation was refused because the writer
   * behind it has no recorded authority (`authority_unattributed`): either a
   * direct request whose principal froze the pre-0096 legacy initiator, or a
   * retained process whose pre-0277 row has no tenancy half. This counts
   * REFUSED MUTATIONS, not unattributed rows - the turn and process admission
   * lanes deliberately still accept a `legacy_unattributed` initiator, and
   * nothing may invent the missing authority or disturb the running provider
   * process.
   */
  "workspace_writer_unattributed",
] as const;

export type TenancyCompatibilityLane = (typeof TENANCY_COMPATIBILITY_LANES)[number];

const TENANCY_COMPATIBILITY_LANE_SET = new Set<string>(TENANCY_COMPATIBILITY_LANES);

export const TENANCY_COMPATIBILITY_LANE_METRIC = {
  name: "opengeni_tenancy_compatibility_lane_uses_total",
  help: "Live uses of an organization-tenancy compatibility lane, by lane.",
} as const;

/**
 * Record one live use of a tenancy compatibility lane. Fail-safe by
 * construction: telemetry must never change an authorization or credential
 * outcome, so a registry failure is counted best-effort and swallowed here.
 */
export function recordTenancyCompatibilityLaneUse(
  observability: Observability | null | undefined,
  lane: TenancyCompatibilityLane,
): void {
  if (!observability) return;
  // An unreviewed lane name must not silently mint a new series.
  if (!TENANCY_COMPATIBILITY_LANE_SET.has(lane)) return;
  try {
    observability.incrementCounter({ ...TENANCY_COMPATIBILITY_LANE_METRIC, labels: { lane } });
  } catch {
    recordObserverFailure(observability, "tenancy_compatibility_lane");
  }
}
