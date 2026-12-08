import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  getArtifactOutboxSettings,
  resolveArtifactOutboxNatsAuth,
  resolveControlSigning,
  resolveNatsComponentAuth,
} from "../src";

const legacy = { selfhostedNatsControlUser: "control", selfhostedNatsControlPassword: "shared" };

describe("per-component NATS logins", () => {
  test("each component uses its own login when configured", () => {
    const settings = {
      ...legacy,
      natsApiUser: "api",
      natsApiPassword: "api-secret",
      natsWorkerUser: "worker",
      natsWorkerPassword: "worker-secret",
    };
    expect(resolveNatsComponentAuth(settings, "api")).toEqual({
      user: "api",
      password: "api-secret",
    });
    expect(resolveNatsComponentAuth(settings, "worker")).toEqual({
      user: "worker",
      password: "worker-secret",
    });
  });

  test("falls back to the shared login of earlier releases, then to none", () => {
    // A blanked password (the chart masks other components' keys) is no login.
    expect(
      resolveNatsComponentAuth({ ...legacy, natsApiUser: "api", natsApiPassword: "" }, "api"),
    ).toEqual({ user: "control", password: "shared" });
    expect(resolveNatsComponentAuth({ natsWorkerUser: "worker" }, "worker")).toBeNull();
  });

  test("the artifact outbox has its own login, both halves or neither", () => {
    const settings = getArtifactOutboxSettings({
      OPENGENI_NATS_ARTIFACT_OUTBOX_USER: "artifact-outbox",
      OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "outbox-secret",
    });
    expect(resolveArtifactOutboxNatsAuth(settings)).toEqual({
      user: "artifact-outbox",
      password: "outbox-secret",
    });
    expect(() =>
      getArtifactOutboxSettings({ OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "outbox-secret" }),
    ).toThrow("configured together");
    // A blank override of the shared user (the chart's) leaves only the own login.
    expect(
      resolveArtifactOutboxNatsAuth(
        getArtifactOutboxSettings({
          OPENGENI_SELFHOSTED_NATS_CONTROL_USER: "",
          OPENGENI_NATS_ARTIFACT_OUTBOX_USER: "artifact-outbox",
          OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "outbox-secret",
        }),
      ),
    ).toEqual({ user: "artifact-outbox", password: "outbox-secret" });
  });
});

describe("control request signing key", () => {
  const pem = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  const body = pem
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");

  test("accepts a PEM, a one-line PEM and a bare base64 body", () => {
    for (const raw of [pem, pem.trim().replaceAll("\n", "\\n"), body]) {
      const signing = resolveControlSigning({
        selfhostedControlSigningKey: raw,
        selfhostedControlSignaturesEnforced: true,
      });
      expect(signing?.enforced).toBe(true);
      expect(signing?.privateKeyPem.replaceAll("\n", "")).toBe(pem.replaceAll("\n", ""));
    }
  });

  test("no key means no signing", () => {
    expect(
      resolveControlSigning({
        selfhostedControlSigningKey: " ",
        selfhostedControlSignaturesEnforced: true,
      }),
    ).toBeNull();
  });
});
