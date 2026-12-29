// End-to-end check of a running Opengeni deployment, run by `helm test`
// (templates/tests/smoke-test.yaml). Prints one PASS, FAIL or SKIP line per
// check, with what to fix on failure, and exits 1 when any check failed.
// Runs in the Opengeni API image with Bun and no other dependencies.

import { randomBytes } from "node:crypto";

const env = process.env;
const apiUrl = (env.OPENGENI_SMOKE_API_URL ?? "").replace(/\/+$/u, "");
const publicUrl = (env.OPENGENI_SMOKE_PUBLIC_URL ?? "").replace(/\/+$/u, "");
// The console origin the API trusts for sign-in (OPENGENI_PUBLIC_BASE_URL),
// which can differ from the address the Ingress serves.
const consoleOrigin = (env.OPENGENI_SMOKE_ORIGIN || publicUrl).replace(/\/+$/u, "");
const email = env.OPENGENI_SMOKE_EMAIL ?? "";
const password = env.OPENGENI_SMOKE_PASSWORD ?? "";
// Deployments without managed sign-in (an access key) use this instead.
const accessKey = env.OPENGENI_SMOKE_ACCESS_KEY ?? "";
// The Secret named in smokeTest.existingSecret, if any. Its keys are read as
// optional, so a missing Secret or key must fail here rather than skip.
const credentialsSecret = env.OPENGENI_SMOKE_SECRET ?? "";
const sandboxMode = env.OPENGENI_SMOKE_SANDBOX ?? "auto";
const sandboxBackend = env.OPENGENI_SANDBOX_BACKEND ?? "";
const timeoutMs = Number(env.OPENGENI_SMOKE_TIMEOUT_SECONDS ?? "300") * 1000;
const release = env.OPENGENI_SMOKE_RELEASE ?? "opengeni";
const namespace = env.OPENGENI_SMOKE_NAMESPACE ?? "opengeni";

const results = [];
const state = {
  baseUrl: apiUrl,
  cookie: "",
  authHeader: {},
  workspaceId: "",
  authMode: "",
  contract: "",
};
// The API rejects state changes from a client built for another API version;
// this script is built for the server it runs against, so it echoes the
// revision the server announces.
const CONTRACT_HEADER = "x-opengeni-api-contract";

class Skip extends Error {}

async function check(name, run) {
  try {
    const detail = await run();
    results.push({ name, status: "PASS", detail });
  } catch (error) {
    const status = error instanceof Skip ? "SKIP" : "FAIL";
    results.push({ name, status, detail: error instanceof Error ? error.message : String(error) });
  }
  const last = results[results.length - 1];
  console.log(`${last.status.padEnd(5)} ${name.padEnd(9)} ${last.detail}`);
  return last.status === "PASS";
}

function headers(extra = {}) {
  return {
    accept: "application/json",
    ...(consoleOrigin ? { origin: consoleOrigin } : {}),
    ...(state.cookie ? { cookie: state.cookie } : {}),
    ...state.authHeader,
    ...(state.contract ? { [CONTRACT_HEADER]: state.contract } : {}),
    ...extra,
  };
}

async function request(method, path, body, base = state.baseUrl, requestTimeoutMs = 30_000) {
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: headers(body === undefined ? {} : { "content-type": "application/json" }),
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      throw new Error(
        `${method} ${path.split("?")[0]} got no answer within ${Math.round(requestTimeoutMs / 1000)}s`,
        { cause: error },
      );
    }
    throw error;
  }
  state.contract = response.headers.get(CONTRACT_HEADER) ?? state.contract;
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, response };
}

function describeFetchError(error, url) {
  const cause = error?.cause ?? error;
  const message = `${cause?.code ?? ""} ${cause?.message ?? String(error)}`.trim();
  if (/certificate|CERT|SSL|TLS/iu.test(message)) {
    return `${url} has no valid TLS certificate yet (${message}). Check the certificate: kubectl -n ${namespace} describe certificate; it needs DNS for the host to point at this machine and port 80 to be reachable for Let's Encrypt.`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS/iu.test(message)) {
    return `${url} does not resolve (${message}). Point a DNS record for the host at the machine's public IP address.`;
  }
  return `${url} could not be reached (${message}). Check that ports 80 and 443 are open to the machine and that the ingress controller runs.`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runTurn(message, payloadExtra) {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  // Event and status reads share the turn's deadline.
  const readTimeout = () => Math.max(1_000, Math.min(30_000, remaining()));
  // Starting a chat on a machine that is still reconnecting after an upgrade
  // can take a minute or more, or be refused while its connection is not yet
  // live, so it shares the turn's time budget.
  const create = () =>
    request(
      "POST",
      `/v1/workspaces/${state.workspaceId}/sessions`,
      {
        initialMessage: message,
        profile: { title: "Smoke check" },
        visibility: "private",
        metadata: { smokeTest: true },
        ...payloadExtra,
      },
      state.baseUrl,
      Math.max(1_000, Math.min(180_000, deadline - Date.now())),
    );
  let created = await create();
  while (
    created.status === 422 &&
    /enrollment|offline/iu.test(created.text) &&
    Date.now() < deadline - 60_000
  ) {
    await sleep(5_000);
    created = await create();
  }
  if (created.status < 200 || created.status > 299) {
    throw new Error(
      `creating a chat returned HTTP ${created.status}: ${created.text.slice(0, 300)}`,
    );
  }
  const sessionId = created.json?.id;
  let status = created.json?.status;
  let list = [];
  let after = 0;
  // Read only the events the check needs, page by page, until the turn ends.
  const readEvents = async () => {
    for (let page = 0; page < 50; page += 1) {
      if (remaining() <= 0) return;
      const events = await request(
        "GET",
        `/v1/workspaces/${state.workspaceId}/sessions/${sessionId}/events?mode=forensic&after=${after}&limit=200&includeTypes=agent.message.completed,agent.toolCall.output,turn.completed,turn.failed,turn.cancelled`,
        undefined,
        state.baseUrl,
        readTimeout(),
      );
      const batch = Array.isArray(events.json) ? events.json : [];
      list = list.concat(batch);
      // A page can end early at its byte limit; the API then says there is
      // more and where to continue.
      const next = Number(events.response.headers.get("x-opengeni-next-after"));
      const last = batch.at(-1)?.sequence;
      if (typeof last === "number") after = Math.max(after, last);
      if (events.response.headers.get("x-opengeni-has-more") !== "true") return;
      if (Number.isFinite(next) && next > after) after = next;
      else if (typeof last !== "number") return;
    }
  };
  const ended = () =>
    list.some((event) => /^turn\.(completed|failed|cancelled)$/u.test(event?.type));
  // A read cut off by the turn's own deadline is not a fault of its own: the
  // turn did not finish in time, which is reported below.
  const untilDeadline = async (read) => {
    try {
      return await read();
    } catch (error) {
      const timedOut = [error, error?.cause].some((cause) => cause?.name === "TimeoutError");
      if (timedOut && remaining() <= 0) return undefined;
      throw error;
    }
  };
  while (Date.now() < deadline) {
    await untilDeadline(readEvents);
    const current = await untilDeadline(() =>
      request(
        "GET",
        `/v1/workspaces/${state.workspaceId}/sessions/${sessionId}`,
        undefined,
        state.baseUrl,
        readTimeout(),
      ),
    );
    status = current?.json?.status ?? status;
    // A turn waiting for a person never finishes by itself.
    if (status === "requires_action") break;
    if (ended() && ["idle", "failed", "cancelled"].includes(status)) break;
    await sleep(Math.min(2_000, Math.max(0, remaining())));
  }
  await untilDeadline(readEvents);
  const failure = list.find((event) => /failed|cancelled/u.test(String(event?.type ?? "")));
  if (status === "requires_action") {
    throw new Error(
      `chat ${sessionId} is waiting for an approval or an answer. Open it in Opengeni to see what it asks; the check needs the agent to run without approvals.`,
    );
  }
  if (status !== "idle" || failure) {
    const detail =
      failure?.payload?.error ?? (failure ? JSON.stringify(failure.payload ?? failure) : "");
    const reason = detail ? ` Error: ${String(detail).slice(0, 400)}.` : "";
    const outcome =
      failure || ["failed", "cancelled"].includes(status)
        ? `ended as "${failure ? failure.type.replace("turn.", "") : status}".`
        : `was still "${status}" after ${Math.round(timeoutMs / 1000)}s.`;
    throw new Error(
      `chat ${sessionId} ${outcome}${reason} Logs: kubectl -n ${namespace} logs deploy/${release}-worker-turns`,
    );
  }
  // The check's chat is not kept in people's chat list.
  await request("PUT", `/v1/workspaces/${state.workspaceId}/sessions/${sessionId}/archive`, {
    archived: true,
  }).catch(() => {});
  return { sessionId, events: list };
}

function agentText(events) {
  return events
    .filter((event) => event?.type === "agent.message.completed")
    .map((event) => JSON.stringify(event.payload ?? {}))
    .join("\n");
}

console.log(`Opengeni smoke check (${publicUrl || apiUrl})`);

const apiReady = await check("api", async () => {
  // Right after an install or upgrade the pods are still starting, so wait
  // up to three minutes in all for the API to report ready, so the failure
  // is printed well within `helm test --timeout`.
  const readyDeadline = Date.now() + 180_000;
  let ready;
  let lastError;
  for (let attempt = 0; attempt === 0 || Date.now() < readyDeadline; attempt += 1) {
    if (attempt > 0) await sleep(Math.min(5_000, Math.max(0, readyDeadline - Date.now())));
    try {
      const remaining = Math.max(1_000, readyDeadline - Date.now());
      ready = await request("GET", "/readyz", undefined, apiUrl, Math.min(30_000, remaining));
      lastError = undefined;
      if (ready.status === 200) break;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) {
    throw new Error(
      `${describeFetchError(lastError, apiUrl)} Check: kubectl -n ${namespace} get pods`,
    );
  }
  if (ready.status !== 200) {
    const failing = Object.entries(ready.json?.checks ?? {})
      .filter(([, value]) => value?.ok === false)
      .map(([key]) => key);
    throw new Error(
      `the API is not ready (HTTP ${ready.status}${failing.length ? `; failing: ${failing.join(", ")}` : ""}). Logs: kubectl -n ${namespace} logs deploy/${release}-api`,
    );
  }
  const health = await request("GET", "/healthz", undefined, apiUrl);
  return `ready (environment ${health.json?.environment ?? "unknown"}, revision ${String(health.json?.deploymentRevision ?? "unknown").slice(0, 12)})`;
});

await check("public", async () => {
  if (!publicUrl) throw new Skip("publicUrl is not set");
  let health;
  try {
    health = await request("GET", "/healthz", undefined, publicUrl);
  } catch (error) {
    throw new Error(describeFetchError(error, publicUrl), { cause: error });
  }
  if (health.status !== 200 || health.json?.ok !== true) {
    throw new Error(
      `${publicUrl}/healthz returned HTTP ${health.status}, not the Opengeni API. Check the Ingress: kubectl -n ${namespace} get ingress`,
    );
  }
  const page = await request("GET", "/", undefined, publicUrl);
  if (page.status !== 200 || !/<html/iu.test(page.text)) {
    throw new Error(`${publicUrl}/ returned HTTP ${page.status}, not the web app`);
  }
  state.baseUrl = publicUrl;
  return `${publicUrl} serves the web app and API over ${publicUrl.startsWith("https://") ? "valid TLS" : "http"}`;
});

const signedIn = await check("sign-in", async () => {
  if (!apiReady) throw new Skip("the API is not ready");
  const config = await request("GET", "/v1/config/client");
  state.authMode = config.json?.auth?.mode ?? "unknown";
  if (state.authMode !== "managedSession") {
    const headerName = config.json?.auth?.headerName;
    if (headerName && !accessKey) {
      if (credentialsSecret) {
        throw new Error(
          `smokeTest.existingSecret is "${credentialsSecret}", but it has no key accessKey, or the Secret does not exist in namespace ${namespace}. Add the deployment's access key: kubectl -n ${namespace} create secret generic ${credentialsSecret} --from-literal=accessKey='<key>'`,
        );
      }
      throw new Skip(
        `auth mode is ${state.authMode}. To also test a model and sandbox, set smokeTest.existingSecret to a Secret with the key accessKey (the deployment's access key)`,
      );
    }
    if (headerName) {
      const scheme = config.json?.auth?.scheme === "bearer" ? "Bearer " : "";
      state.authHeader = { [headerName]: `${scheme}${accessKey}` };
    }
    const me = await request("GET", "/v1/access/me");
    if (me.status !== 200) {
      const hint = headerName ? " Check accessKey in the smoke test Secret." : "";
      throw new Error(
        `auth mode is ${state.authMode} and /v1/access/me returned HTTP ${me.status}.${hint}`,
      );
    }
    state.workspaceId = me.json?.defaultWorkspaceId ?? "";
    return headerName
      ? `auth mode is ${state.authMode}; the access key works`
      : `auth mode is ${state.authMode}; no sign-in needed`;
  }
  const wrong = await request("POST", "/v1/auth/sign-in/email", {
    email: `smoke-${randomBytes(4).toString("hex")}@invalid.example`,
    password: randomBytes(12).toString("hex"),
  });
  if (![401, 403].includes(wrong.status)) {
    throw new Error(
      `signing in with a wrong password returned HTTP ${wrong.status}, expected 401 or 403: ${wrong.text.slice(0, 200)}`,
    );
  }
  if (!email || !password) {
    if (credentialsSecret) {
      const missing = [!email && "email", !password && "password"].filter(Boolean).join(" and ");
      throw new Error(
        `smokeTest.existingSecret is "${credentialsSecret}", but it has no key ${missing}, or the Secret does not exist in namespace ${namespace}.`,
      );
    }
    throw new Skip(
      "sign-in refuses a wrong password. To also sign in and test a model and sandbox, set smokeTest.existingSecret to a Secret with the keys email and password",
    );
  }
  const signIn = await request("POST", "/v1/auth/sign-in/email", { email, password });
  if (signIn.status !== 200) {
    const code = signIn.json?.code ?? "";
    const hint =
      code === "SIGN_IN_EMAIL_NOT_ALLOWED"
        ? " Add the address to OPENGENI_ALLOWED_USER_EMAILS."
        : signIn.status === 401
          ? " Check the email and password in the smoke test Secret, and that you signed up with them."
          : "";
    throw new Error(`signing in as ${email} returned HTTP ${signIn.status} ${code}.${hint}`);
  }
  state.cookie = (signIn.response.headers.getSetCookie?.() ?? [])
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  const me = await request("GET", "/v1/access/me");
  if (me.status !== 200) {
    throw new Error(
      `signed in, but /v1/access/me returned HTTP ${me.status}: ${me.text.slice(0, 200)}`,
    );
  }
  state.workspaceId = me.json?.defaultWorkspaceId ?? "";
  return `signed in as ${email}`;
});

const haveWorkspace = async () => {
  if (!signedIn) throw new Skip("not signed in");
  if (!state.workspaceId) {
    const workspaces = await request("GET", "/v1/workspaces");
    const list = Array.isArray(workspaces.json)
      ? workspaces.json
      : (workspaces.json?.workspaces ?? []);
    state.workspaceId = list.find((workspace) => typeof workspace?.id === "string")?.id ?? "";
  }
  if (!state.workspaceId) {
    throw new Error(
      "the account has no workspace yet; open the web app once to finish setting it up",
    );
  }
};

await check("model", async () => {
  await haveWorkspace();
  const nonce = randomBytes(4).toString("hex");
  const { sessionId, events } = await runTurn(
    `This is an automated check. Reply with exactly this text and nothing else: smoke-${nonce}`,
    { sandboxBackend: "none" },
  );
  if (!agentText(events).includes(`smoke-${nonce}`)) {
    throw new Error(`the reply in chat ${sessionId} did not contain smoke-${nonce}`);
  }
  return `the default model replied (chat ${sessionId})`;
});

await check("sandbox", async () => {
  if (sandboxMode === "skip") throw new Skip("smokeTest.sandbox is skip");
  if (!sandboxBackend || sandboxBackend === "none") {
    throw new Skip("OPENGENI_SANDBOX_BACKEND is none");
  }
  await haveWorkspace();
  const target = {};
  if (sandboxBackend === "selfhosted") {
    // A machine reconnects for a few seconds after an upgrade restarts NATS.
    // A server without a screen reports display_unavailable and still runs
    // commands.
    const usable = (machine) => ["online", "display_unavailable"].includes(machine?.state);
    let machines = [];
    let online;
    for (let attempt = 0; attempt < 12 && !online; attempt += 1) {
      if (attempt > 0) await sleep(5_000);
      const listed = await request("GET", `/v1/workspaces/${state.workspaceId}/machines`);
      machines = (listed.json?.machines ?? []).filter(
        (machine) => machine?.isSessionGroup !== true,
      );
      online = machines.find(usable);
    }
    if (!online) {
      const seen = machines.map((machine) => `${machine.name}: ${machine.state}`).join(", ");
      throw new Skip(
        `no Connected Machine is online in this workspace${seen ? ` (${seen})` : ""}. Connect one under Settings, Machines in the web app, then run the check again`,
      );
    }
    target.targetSandboxId = online.sandboxId;
    target.label = online.name;
  }
  const nonce = randomBytes(4).toString("hex");
  const { sessionId, events } = await runTurn(
    `This is an automated check. Run this shell command in your sandbox: printf 'sandbox-%s\\n' ${nonce} | rev\nThen reply with its output only.`,
    target.targetSandboxId ? { targetSandboxId: target.targetSandboxId } : {},
  );
  const expected = `sandbox-${nonce}`.split("").reverse().join("");
  // Only tool output counts: the reply and turn summary could contain a
  // string the model reversed itself.
  const commandOutput = events
    .filter((event) => event?.type === "agent.toolCall.output")
    .map((event) => JSON.stringify(event.payload ?? {}))
    .join("\n");
  if (!commandOutput.includes(expected)) {
    throw new Error(
      `no command in chat ${sessionId} printed ${expected}; the agent did not run it in a ${sandboxBackend} sandbox`,
    );
  }
  return `a ${sandboxBackend} sandbox${target.label ? ` (${target.label})` : ""} ran a command (chat ${sessionId})`;
});

const failed = results.filter((result) => result.status === "FAIL").length;
const passed = results.filter((result) => result.status === "PASS").length;
const skipped = results.length - failed - passed;
console.log(
  `\n${failed ? "FAILED" : "PASSED"}: ${passed} passed, ${failed} failed, ${skipped} skipped`,
);
process.exit(failed ? 1 : 0);
