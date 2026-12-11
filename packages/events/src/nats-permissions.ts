// packages/events/src/nats-permissions.ts — the NATS subject allow-lists of
// every static login in the shared application account.
//
// Each Opengeni component signs in to NATS as its own user and may publish and
// subscribe ONLY the subjects listed here; nats-server denies everything else,
// including the whole `$SYS.>` tree. Only the auth-callout responder may read
// `$SYS.REQ.USER.AUTH`. This module is the single source of truth: the Helm
// chart's files/nats-permissions.json, the development NATS config and the
// isolation tests are all checked against it.
//
// Enrolled machine agents are not static users: the auth-callout responder
// mints each one a JWT limited to its own process subtree (nats-jwt.ts), and
// they answer requests only through a response permission.

/** A static NATS login's publish and subscribe allow-lists. */
export interface NatsSubjectPermissions {
  readonly publish: readonly string[];
  readonly subscribe: readonly string[];
  /** May publish exactly one reply to each request delivered to it. */
  readonly allowResponses?: boolean;
}

/** The components that connect to NATS with their own static login. */
export type NatsComponent = "api" | "worker" | "artifactOutbox" | "callout";

const SESSION_EVENTS = "workspaces.*.sessions.*.events";
const WORKSPACE_CONTROL = "workspaces.*.control";
const AGENT_CONNECTION = "agent.*.*.connection.*";
/** nats.js request/reply inboxes (the default `_INBOX` prefix). */
const INBOXES = "_INBOX.>";

/**
 * Per-component allow-lists.
 *
 * - `api`: session and workspace live fan-out, the compute agent gateway (it
 *   bridges every compute sandbox agent's own subjects, so it needs the whole
 *   `agent.>` tree), Codemode dispatch requests, Office workbook relay, the
 *   editable-artifact live hints it serves, and its own request inboxes.
 * - `worker` (both worker tiers): session and workspace publishes, the session
 *   steer watch, Connected Machine control requests (`.rpc` and replayed
 *   deliveries), op-stream frames, acknowledgements and the reconnect notice,
 *   Codemode dispatch, and its own request inboxes.
 * - `artifactOutbox`: only the editable-artifact hints it dispatches.
 * - `callout`: only the authorization requests nats-server sends it; it
 *   answers each through its response permission.
 */
export const NATS_COMPONENT_PERMISSIONS: Readonly<Record<NatsComponent, NatsSubjectPermissions>> =
  Object.freeze({
    api: Object.freeze({
      publish: Object.freeze([
        SESSION_EVENTS,
        WORKSPACE_CONTROL,
        "agent.>",
        "codemode.*.*.dispatch",
        "office.>",
        INBOXES,
      ]),
      subscribe: Object.freeze([
        SESSION_EVENTS,
        WORKSPACE_CONTROL,
        "agent.>",
        "office.>",
        "editable_artifacts.v1.>",
        INBOXES,
      ]),
    }),
    worker: Object.freeze({
      publish: Object.freeze([
        SESSION_EVENTS,
        WORKSPACE_CONTROL,
        `${AGENT_CONNECTION}.rpc`,
        `${AGENT_CONNECTION}.rpc.>`,
        `${AGENT_CONNECTION}.ack`,
        INBOXES,
      ]),
      subscribe: Object.freeze([
        SESSION_EVENTS,
        `${AGENT_CONNECTION}.hello`,
        `${AGENT_CONNECTION}.op.>`,
        "codemode.*.*.dispatch",
        INBOXES,
      ]),
    }),
    artifactOutbox: Object.freeze({
      publish: Object.freeze(["editable_artifacts.v1.>"]),
      subscribe: Object.freeze([]),
    }),
    callout: Object.freeze({
      publish: Object.freeze([]),
      subscribe: Object.freeze(["$SYS.REQ.USER.AUTH"]),
      allowResponses: true,
    }),
  });

/**
 * The shared `control` login of releases before per-component users. While a
 * rolling upgrade still runs older pods it stays, limited to the union of the
 * application components' subjects (never `$SYS`), so those pods keep working;
 * an operator removes it once every pod runs a release that signs in as its own
 * component.
 */
export function legacyControlPermissions(): NatsSubjectPermissions {
  const union = (pick: (permissions: NatsSubjectPermissions) => readonly string[]) => [
    ...new Set(
      (["api", "worker", "artifactOutbox"] as const).flatMap((component) =>
        pick(NATS_COMPONENT_PERMISSIONS[component]),
      ),
    ),
  ];
  return {
    publish: union((permissions) => permissions.publish),
    subscribe: union((permissions) => permissions.subscribe),
  };
}

/** One static user of the application account, as nats-server config. */
export interface NatsStaticUser {
  user: string;
  password: string;
  permissions: NatsSubjectPermissions;
}

function natsString(value: string): string {
  return JSON.stringify(value);
}

function natsList(values: readonly string[]): string {
  return `[${values.map(natsString).join(", ")}]`;
}

/** nats-server reads an empty allow list as no limit, so none denies all. */
function natsSubjectPermission(subjects: readonly string[]): string {
  return subjects.length > 0 ? `{ allow: ${natsList(subjects)} }` : `{ deny: [">"] }`;
}

/** A static user's nats-server config entry, permissions included. */
export function renderNatsStaticUser(user: NatsStaticUser): string {
  const { publish, subscribe, allowResponses } = user.permissions;
  return [
    `{ user: ${natsString(user.user)}, password: ${natsString(user.password)}, permissions: {`,
    ` publish: ${natsSubjectPermission(publish)},`,
    ` subscribe: ${natsSubjectPermission(subscribe)}`,
    allowResponses ? `, allow_responses: true` : "",
    ` } }`,
  ].join("");
}

/** Inputs of the application account's auth-callout configuration. */
export interface NatsAuthCalloutConfigInput {
  accountName: string;
  /** The callout issuer account public key (`A...`). */
  issuer: string;
  /** The responder's curve public key (`X...`); requests are encrypted to it. */
  xkey?: string;
  callout: { user: string; password: string };
  components: Partial<
    Record<Exclude<NatsComponent, "callout">, { user: string; password: string }>
  >;
  /** The pre-component shared login, kept during a rolling upgrade. */
  legacyControl?: { user: string; password: string };
}

/**
 * The `accounts` and `authorization` blocks of a nats-server config with
 * auth callout and per-component static users. Every static user bypasses the
 * callout; every other connection into the account is delegated to it.
 */
export function renderNatsAuthCalloutConfig(input: NatsAuthCalloutConfigInput): string {
  const users: NatsStaticUser[] = [
    { ...input.callout, permissions: NATS_COMPONENT_PERMISSIONS.callout },
  ];
  for (const component of ["api", "worker", "artifactOutbox"] as const) {
    const login = input.components[component];
    if (login) users.push({ ...login, permissions: NATS_COMPONENT_PERMISSIONS[component] });
  }
  if (input.legacyControl) {
    users.push({ ...input.legacyControl, permissions: legacyControlPermissions() });
  }
  const names = new Set(users.map((user) => user.user));
  if (names.size !== users.length) {
    throw new Error("NATS static users must have distinct names");
  }
  return `accounts {
  ${natsString(input.accountName)}: {
    users: [
${users.map((user) => `      ${renderNatsStaticUser(user)}`).join("\n")}
    ]
  }
  SYS: {}
}
system_account: SYS

authorization {
  auth_callout {
    issuer: ${input.issuer}
    auth_users: ${natsList(users.map((user) => user.user))}
    account: ${natsString(input.accountName)}
${input.xkey ? `    xkey: ${input.xkey}\n` : ""}  }
}
`;
}
