import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import {
  CONTROL_SIGNATURE_HEADER,
  NATS_COMPONENT_PERMISSIONS,
  createControlRequestSigner,
  isAgentControlDelivery,
  legacyControlPermissions,
  renderNatsAuthCalloutConfig,
  verifyControlSignature,
} from "../src/index";

const repoFile = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

const allSubjects = (component: keyof typeof NATS_COMPONENT_PERMISSIONS) => [
  ...NATS_COMPONENT_PERMISSIONS[component].publish,
  ...NATS_COMPONENT_PERMISSIONS[component].subscribe,
];

describe("NATS component permissions", () => {
  test("only the auth-callout responder touches $SYS, and only the auth subject", () => {
    expect(allSubjects("callout")).toEqual(["$SYS.REQ.USER.AUTH"]);
    for (const component of ["api", "worker", "artifactOutbox"] as const) {
      expect(allSubjects(component).filter((subject) => subject.startsWith("$"))).toEqual([]);
      expect(allSubjects(component)).not.toContain(">");
    }
    expect(
      [...legacyControlPermissions().publish, ...legacyControlPermissions().subscribe].filter(
        (subject) => subject.startsWith("$") || subject === ">",
      ),
    ).toEqual([]);
  });

  test("the artifact outbox may only publish editable-artifact hints", () => {
    expect(NATS_COMPONENT_PERMISSIONS.artifactOutbox).toEqual({
      publish: ["editable_artifacts.v1.>"],
      subscribe: [],
    });
  });

  test("the chart's permission file matches the source of truth", () => {
    const chart = JSON.parse(repoFile("deploy/helm/opengeni/files/nats-permissions.json"));
    expect(chart).toEqual(
      JSON.parse(
        JSON.stringify({
          ...NATS_COMPONENT_PERMISSIONS,
          legacyControl: legacyControlPermissions(),
        }),
      ),
    );
  });

  test("renders empty lists as deny-all, since nats-server reads an empty allow as no limit", () => {
    const config = renderNatsAuthCalloutConfig({
      accountName: "APP",
      issuer: "AISSUER",
      xkey: "XKEY",
      callout: { user: "auth", password: "a" },
      components: { artifactOutbox: { user: "artifact-outbox", password: "o" } },
    });
    expect(config).not.toContain("allow: []");
    expect(config).toContain(
      '{ user: "auth", password: "a", permissions: { publish: { deny: [">"] }, subscribe: { allow: ["$SYS.REQ.USER.AUTH"] }, allow_responses: true } }',
    );
    expect(config).toContain(
      '{ user: "artifact-outbox", password: "o", permissions: { publish: { allow: ["editable_artifacts.v1.>"] }, subscribe: { deny: [">"] } } }',
    );
    expect(config).toContain('auth_users: ["auth", "artifact-outbox"]');
    expect(config).toContain("xkey: XKEY");
  });

  test("rejects duplicate static user names", () => {
    expect(() =>
      renderNatsAuthCalloutConfig({
        accountName: "APP",
        issuer: "A",
        callout: { user: "auth", password: "a" },
        components: { api: { user: "auth", password: "b" } },
      }),
    ).toThrow("distinct");
  });

  test("deploy/nats/auth-callout.conf carries the rendered configuration", () => {
    const file = repoFile("deploy/nats/auth-callout.conf");
    const begin = file.indexOf("\n", file.indexOf("# BEGIN generated"));
    const end = file.indexOf("# END generated");
    const block = file
      .slice(begin + 1, end)
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    expect(block).toBe(
      renderNatsAuthCalloutConfig({
        accountName: "APP",
        issuer: "__CALLOUT_ISSUER_PUBLIC_KEY__",
        xkey: "__CALLOUT_XKEY_PUBLIC_KEY__",
        callout: { user: "auth", password: "__CALLOUT_RESPONDER_PASSWORD__" },
        components: {
          api: { user: "api", password: "__API_PASSWORD__" },
          worker: { user: "worker", password: "__WORKER_PASSWORD__" },
          artifactOutbox: { user: "artifact-outbox", password: "__ARTIFACT_OUTBOX_PASSWORD__" },
        },
      }),
    );
  });
});

describe("control request signatures", () => {
  // The same vector is pinned in the agent (control_signature.rs).
  const seed = Buffer.alloc(32, 1);
  const pem = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  })
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  const subject = "agent.ws.agent.connection.instance.rpc";
  const payload = new Uint8Array([10, 3, 97, 98, 99]);

  test("matches the agent's cross-check vector", () => {
    const signer = createControlRequestSigner(pem);
    expect(signer.verificationKey).toBe("iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w");
    expect(signer.sign(subject, payload)).toBe(
      "qGrrflURVtBHiHv62wcZis9m2087D-Q1jV0t0c79BmwGGp7K_NRcS7cnV935xes_IhPAMKQGeO6WX0hh89PcDA",
    );
    expect(CONTROL_SIGNATURE_HEADER).toBe("Opengeni-Control-Signature");
  });

  test("binds the exact subject and payload", () => {
    const signer = createControlRequestSigner(pem);
    const signature = signer.sign(subject, payload)!;
    expect(verifyControlSignature(signer.verificationKey, subject, payload, signature)).toBe(true);
    expect(
      verifyControlSignature(
        signer.verificationKey,
        "agent.ws.agent.connection.other.rpc",
        payload,
        signature,
      ),
    ).toBe(false);
    expect(
      verifyControlSignature(signer.verificationKey, subject, new Uint8Array([1]), signature),
    ).toBe(false);
  });

  test("signs only agent control deliveries", () => {
    expect(isAgentControlDelivery("agent.w.a.connection.i.rpc")).toBe(true);
    expect(isAgentControlDelivery("agent.w.a.connection.i.rpc.replay.1")).toBe(true);
    expect(isAgentControlDelivery("agent.w.a.connection.i.hello")).toBe(false);
    const signer = createControlRequestSigner(pem);
    expect(signer.sign("workspaces.w.control", payload)).toBeUndefined();
  });

  test("rejects a non-Ed25519 key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    expect(() => createControlRequestSigner(rsa)).toThrow(
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY must be an Ed25519 private key",
    );
  });

  test("names the setting, and never the key, when the key can't be read", () => {
    const body = "bm90LWEta2V5LWJ1dC1zZWNyZXQ";
    for (const bad of [
      body,
      `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
      pem.replace("-----END PRIVATE KEY-----", ""),
    ]) {
      let error: unknown;
      try {
        createControlRequestSigner(bad);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY must be an Ed25519 private key (PKCS#8 PEM)",
      );
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
