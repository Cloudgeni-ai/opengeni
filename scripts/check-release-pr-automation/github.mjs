import { assertPositiveInteger, assertString, invariant, record } from "./assertions.mjs";
import { repositoryPath } from "./context.mjs";
import { RELEASE_AUTOMATION_CONTRACT, maximumPages, recordsPerPage } from "./contract.mjs";

export function githubClient(fetchImpl, token) {
  invariant(typeof fetchImpl === "function", "fetch implementation is missing");
  const request = async (method, path, body, allowedStatuses = []) => {
    invariant(typeof path === "string" && path.startsWith("/"), "GitHub API path is invalid");
    const response = await fetchImpl(`${RELEASE_AUTOMATION_CONTRACT.apiUrl}${path}`, {
      method,
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "opengeni-release-pr-automation",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    invariant(
      response?.ok === true || allowedStatuses.includes(response?.status),
      `GitHub API ${method} ${path} failed with HTTP ${response?.status ?? "unknown"}`,
    );
    if (response.status === 204) return { status: response.status, value: null };
    return { status: response.status, value: await response.json() };
  };
  return {
    artifactBytes: async (id) => {
      const path = repositoryPath(
        `/actions/artifacts/${assertPositiveInteger(id, "artifact ID")}/zip`,
      );
      let response = await fetchImpl(`${RELEASE_AUTOMATION_CONTRACT.apiUrl}${path}`, {
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "opengeni-release-pr-automation",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (response.status === 302) {
        const location = new URL(
          assertString(response.headers.get("location"), "artifact download location"),
        );
        invariant(location.protocol === "https:", "artifact download must use HTTPS");
        // The signed storage URL must never receive the GitHub credential.
        response = await fetchImpl(location.href, { redirect: "error" });
      }
      invariant(response.ok === true && response.body, "artifact download failed");
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        invariant(size <= 2 * 1024 * 1024, "release receipt archive exceeds 2 MiB");
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    },
    jobLogBytes: async (id, maximumBytes) => {
      const path = repositoryPath(`/actions/jobs/${assertPositiveInteger(id, "job ID")}/logs`);
      let response = await fetchImpl(`${RELEASE_AUTOMATION_CONTRACT.apiUrl}${path}`, {
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "opengeni-release-pr-automation",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (response.status === 302) {
        const location = new URL(
          assertString(response.headers.get("location"), "job log download location"),
        );
        invariant(location.protocol === "https:", "job log download must use HTTPS");
        // The signed storage URL must never receive the GitHub credential.
        response = await fetchImpl(location.href, { redirect: "error" });
      }
      invariant(response.ok === true && response.body, "job log download failed");
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        invariant(size <= maximumBytes, "job log exceeds its size bound");
        chunks.push(Buffer.from(chunk));
      }
      invariant(size > 0, "job log is empty");
      return Buffer.concat(chunks);
    },
    get: async (path) => (await request("GET", path)).value,
    getOptional: async (path) => {
      const result = await request("GET", path, undefined, [404]);
      return result.status === 404 ? null : result.value;
    },
    patch: async (path, body) => (await request("PATCH", path, body)).value,
    post: async (path, body) => (await request("POST", path, body)).value,
    postAllowing: async (path, body, allowedStatuses) =>
      request("POST", path, body, allowedStatuses),
  };
}

export function assertRepository(value) {
  invariant(value?.full_name === RELEASE_AUTOMATION_CONTRACT.repository, "repository changed");
  invariant(
    value?.owner?.login === RELEASE_AUTOMATION_CONTRACT.owner &&
      value.owner.type === "Organization",
    "repository owner changed",
  );
  invariant(
    value?.default_branch === RELEASE_AUTOMATION_CONTRACT.defaultBranch,
    "default branch changed",
  );
  invariant(
    value?.archived === false && value?.disabled === false && value?.private === false,
    "repository is not an active public repository",
  );
}

export function assertIdentity(actual, expected, label) {
  const identity = record(actual, label);
  assertString(identity.login, `${label} login`);
  const id = assertPositiveInteger(identity.id, `${label} numeric identity`);
  invariant(id === expected.id, `${label} numeric identity changed`);
  invariant(
    identity.type === "User" || identity.type === "Bot",
    `${label} account type is invalid`,
  );
  invariant(identity.type === expected.type, `${label} account type changed`);
  return identity;
}

export async function paginatedArray(api, path, label) {
  const rows = [];
  for (let page = 1; page <= maximumPages; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const value = await api.get(`${path}${separator}per_page=${recordsPerPage}&page=${page}`);
    invariant(Array.isArray(value), `${label} is invalid`);
    rows.push(...value);
    if (value.length < recordsPerPage) return rows;
  }
  throw new Error(`${label} exceeded ${maximumPages * recordsPerPage} records`);
}

export async function paginatedCheckRuns(api, sha) {
  const rows = [];
  for (let page = 1; page <= maximumPages; page += 1) {
    const value = await api.get(
      repositoryPath(
        `/commits/${sha}/check-runs?filter=all&per_page=${recordsPerPage}&page=${page}`,
      ),
    );
    invariant(Array.isArray(value?.check_runs), "check-run listing is invalid");
    rows.push(...value.check_runs);
    if (value.check_runs.length < recordsPerPage) return rows;
  }
  throw new Error(`check-run listing exceeded ${maximumPages * recordsPerPage} records`);
}
