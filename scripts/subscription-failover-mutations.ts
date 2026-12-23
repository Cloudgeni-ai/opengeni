/**
 * Source changes that a named failover test must catch. `before` must occur
 * exactly once in its file, and `testName` must start a test's title;
 * `test/subscription-failover-mutations.test.ts` checks both on every change.
 */
const world = "packages/db/src/subscription-core/failover-world.ts";
const placement = "packages/db/src/subscription-core/failover.ts";
const eligibility = "packages/subscriptions/src/eligibility.ts";
const readiness = "packages/db/src/subscription-core/failover-readiness.ts";
const requests = "packages/db/src/subscription-core/requests.ts";
export const pg = "packages/db/test/subscription-core-failover-postgres.test.ts";
export const unit = "packages/db/test/subscription-core-failover.test.ts";
export type Mutation = {
  id: string;
  file: string;
  before: string;
  after: string;
  testName: string;
  unit?: boolean;
};
export const mutations: Mutation[] = [
  {
    id: "ignore-first-insert-serialization",
    file: world,
    before: "if (lockBindings)\n      await tx.execute(sql`select pg_advisory_xact_lock",
    after: "if (false)\n      await tx.execute(sql`select pg_advisory_xact_lock",
    testName: "D-33 first-insert serialization",
  },
  {
    id: "uncertain-catalog-is-ready",
    file: readiness,
    before: "rows[0]!.known === true",
    after: "rows[0]!.known !== true",
    testName: "D-46 catalog uncertainty",
    unit: true,
  },
  {
    id: "ignore-default-off",
    file: world,
    before: 'if (request.crossProviderFailoverEnabled !== true) return { status: "home_only" };',
    after: "",
    testName: "D-43 disabled failover world",
    unit: true,
  },
  {
    id: "ignore-attempt-generation",
    file: placement,
    before: "Number(row.execution_generation) === request.executionGeneration",
    after: "true",
    testName: "D-33 attempt-fence parity",
    unit: true,
  },
  {
    id: "ignore-kind",
    file: readiness,
    before: "rows[0]!.connection_kind !== subscriptionCoreConnectionKind(provider)",
    after: "false",
    testName: "D-34 unreadable readiness",
  },
  {
    id: "ignore-rolling-index",
    file: readiness,
    before: "rows[0]!.blocked === false",
    after: "true",
    testName: "D-46 rolling uniqueness",
  },
  {
    id: "ignore-only-model",
    file: world,
    before: "(!binding?.onlyThisModel || binding.modelId === model.id)",
    after: "true",
    testName: "D-46 target pin filters",
  },
  {
    id: "ignore-target-pin",
    file: world,
    before: "binding.connectionId === connection.id,",
    after: "true,",
    testName: "D-46 target pin filters",
  },
  {
    id: "ignore-frozen-pool",
    file: world,
    before: "const frozenRows = unrestricted",
    after: "const frozenRows = true",
    testName: "D-42/D-51 a frozen carrier without shared capacity",
  },
  {
    id: "ignore-own-switch",
    file: eligibility,
    before: 'connection.ownership.kind === "shared" || ownSubscriptionTurnedOn(input, connection)',
    after: "true",
    testName: "D-53 own subscriptions turned on here",
  },
  {
    id: "ignore-model-entitlement",
    file: world,
    before: "connection.observedModelSlugs!.includes(model.upstreamModelId)",
    after: "true",
    testName: "D-35 per-model upstream entitlement",
  },
  {
    id: "ignore-current-turn-continuity",
    file: placement,
    before: "serving.thisTurn &&",
    after: "false &&",
    testName: "D-36 current-turn serving revision",
  },
  {
    id: "ignore-previous-turn-continuity",
    file: world,
    before: "if (!previous) return home;",
    after: "return home;\n  if (!previous) return home;",
    testName: "D-36 continuity keeps warm fallback",
  },
  {
    id: "ignore-foreign-live-lease",
    file: placement,
    before:
      'return existing.live ? { kind: "lease_busy", leasedUntil: existing.leasedUntil } : null;',
    after: "return null;",
    testName: "D-33 older foreign lease",
  },
  {
    id: "ignore-refusal-count",
    file: placement,
    before: "return count;",
    after: "return 0;",
    testName: "D-39 refusal count",
  },
  {
    id: "ignore-health-deadline",
    file: placement,
    before: "return deadlines.length ? new Date(Math.min(...deadlines)) : null;",
    after: "return null;",
    testName: "D-41 reports earliest reset",
  },
  {
    id: "ignore-commit-clock-cas",
    file: placement,
    before: "(seen.lastModelCallAt?.getTime() ?? 0) === decided.lastModelCallAt",
    after: "true",
    testName: "D-33 parity copies preserve",
  },
  {
    id: "ignore-context-clear",
    file: world,
    before: "type = 'session.context.cleared'",
    after: "type = 'session.context.never'",
    testName: "D-33 parity copies preserve",
  },
  {
    id: "typed-closed-source-exemption",
    file: requests,
    before: "and request.provider = ${providerId} and attempt.state = 'closed'",
    after: "and attempt.state = 'closed'",
    testName: "D-38 unresolved source requests",
  },
  {
    id: "sql-closed-source-exemption",
    file: pg,
    before: "fixture = failoverFixture(shared, [home, target], models);",
    after: `fixture = failoverFixture(shared, [home, target], models);
  const [mutatedRoutine] = await shared.admin<{ definition: string }[]>\
    \`select pg_get_functiondef('opengeni_private.guard_subscription_disconnect_admission()'::regprocedure) as definition\`;
  const anchor = "AND prior.provider = NEW.provider AND attempt.state = 'closed'";
  if (mutatedRoutine!.definition.split(anchor).length !== 2) throw new Error('SQL mutation anchor drift');
  await shared.admin.unsafe(mutatedRoutine!.definition.replace(anchor, "AND attempt.state = 'closed'"));`,
    testName: "D-38 unresolved source requests",
  },
];

/** What makes a mutation test nothing, or null when it is sound. */
export async function mutationDrift(mutation: Mutation): Promise<string | null> {
  const found = (await Bun.file(mutation.file).text()).split(mutation.before).length - 1;
  if (found !== 1) return `its text occurs ${found} times in ${mutation.file}`;
  const tests = mutation.unit ? unit : pg;
  return (await Bun.file(tests).text()).includes(`test("${mutation.testName}`)
    ? null
    : `no test "${mutation.testName}" in ${tests}`;
}
