import { createHash } from "node:crypto";
import { positiveIntegerPattern, shaPattern } from "./contract.mjs";

export function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

export function record(value, label) {
  invariant(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${label} is invalid`,
  );
  return value;
}

export function assertString(value, label) {
  invariant(typeof value === "string" && value.length > 0, `${label} is missing`);
  return value;
}

export function assertSha(value, label) {
  invariant(
    typeof value === "string" && shaPattern.test(value),
    `${label} is not a lowercase Git SHA`,
  );
  return value;
}

export function assertPositiveInteger(value, label) {
  const text = String(value ?? "");
  invariant(positiveIntegerPattern.test(text), `${label} is not a positive integer`);
  const parsed = Number(text);
  invariant(Number.isSafeInteger(parsed), `${label} is outside the safe integer range`);
  return parsed;
}

export function assertTimestamp(value, label) {
  const timestamp = Date.parse(assertString(value, label));
  invariant(Number.isFinite(timestamp), `${label} is invalid`);
  return timestamp;
}

export function requiredEnvironment(env, names) {
  for (const name of names) assertString(env[name], name);
}

export function canonicalSha256(value) {
  const canonical = Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
