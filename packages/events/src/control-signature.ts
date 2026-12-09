// packages/events/src/control-signature.ts — Ed25519 signatures on Connected
// Machine control requests.
//
// A control request reaches an agent on its exact process RPC subject
// (`agent.<ws>.<agent>.connection.<instance>.rpc`, or a replayed delivery
// below it). NATS subject permissions decide who may publish there; the
// signature lets the agent itself check that the request came from a component
// holding the control signing key. The signed message binds the exact subject
// (so a signature never transfers to another agent or process) and the request
// bytes. Agents learn the verification key over HTTPS from their enrollment or
// credential renewal, never over NATS.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

/** The NATS header that carries the signature (base64url, no padding). */
export const CONTROL_SIGNATURE_HEADER = "Opengeni-Control-Signature";

const SIGNATURE_DOMAIN = "opengeni-control-request/v1\n";
const AGENT_CONTROL_DELIVERY = /^agent\.[^.]+\.[^.]+\.connection\.[^.]+\.rpc(?:\.[^.]+)*$/u;
const encoder = new TextEncoder();

/** Whether a subject is an agent control delivery that must carry a signature. */
export function isAgentControlDelivery(subject: string): boolean {
  return AGENT_CONTROL_DELIVERY.test(subject);
}

/** The bytes a control signature covers: domain, subject, newline, payload. */
export function controlSignatureMessage(subject: string, payload: Uint8Array): Buffer {
  return Buffer.concat([encoder.encode(`${SIGNATURE_DOMAIN}${subject}\n`), payload]);
}

/** Signs control requests; holds the private key only in this process. */
export interface ControlRequestSigner {
  /** The verification key agents receive: base64url of the raw 32-byte key. */
  readonly verificationKey: string;
  /** The header value for a delivery, or undefined for a non-control subject. */
  sign(subject: string, payload: Uint8Array): string | undefined;
}

function ed25519PrivateKey(pem: string): KeyObject {
  const key = createPrivateKey({ key: pem, format: "pem" });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("The control signing key must be an Ed25519 private key (PKCS#8 PEM)");
  }
  return key;
}

/** The raw 32-byte public key of an Ed25519 key, base64url. */
function rawPublicKey(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("The control signing key has no Ed25519 public key");
  return jwk.x;
}

export function createControlRequestSigner(privateKeyPem: string): ControlRequestSigner {
  const privateKey = ed25519PrivateKey(privateKeyPem);
  return Object.freeze({
    verificationKey: rawPublicKey(privateKey),
    sign(subject: string, payload: Uint8Array): string | undefined {
      if (!isAgentControlDelivery(subject)) return undefined;
      return sign(null, controlSignatureMessage(subject, payload), privateKey).toString(
        "base64url",
      );
    },
  });
}

/** The verification key of a PEM private key (what agents are given). */
export function controlVerificationKey(privateKeyPem: string): string {
  return rawPublicKey(ed25519PrivateKey(privateKeyPem));
}

/** A short, non-secret identifier of a verification key, for logs. */
export function controlVerificationKeyId(verificationKey: string): string {
  return createHash("sha256").update(verificationKey).digest("hex").slice(0, 16);
}

/** Checks a signature the way an agent does. Used by tests and diagnostics. */
export function verifyControlSignature(
  verificationKey: string,
  subject: string,
  payload: Uint8Array,
  signature: string,
): boolean {
  try {
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: verificationKey },
      format: "jwk",
    });
    return verify(
      null,
      controlSignatureMessage(subject, payload),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}
