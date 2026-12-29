import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep the managed email refusal field and reserved-domain flag", () => {
  const lines: string[] = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (line: string) => lines.push(line);
  console.warn = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "api" },
    );
    observability.error("Managed email_verification email failed (recipient_refused)", {
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "failed",
      deliveryErrorClass: "recipient_refused",
      emailKind: "email_verification",
      emailProvider: "resend",
      providerErrorName: "validation_error",
      providerErrorField: "to",
    });
    observability.warn("Managed email_verification email not sent: reserved recipient domain", {
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "failed",
      deliveryErrorClass: "recipient_refused",
      emailKind: "email_verification",
      emailProvider: "resend",
      reservedRecipientDomain: true,
    });
    // Anything outside the allowlist is dropped, never published.
    observability.error("Managed password_reset email failed (validation_error)", {
      errorClass: "ManagedEmailDeliveryError",
      deliveryOutcome: "failed",
      emailKind: "password_reset",
      providerErrorField: "person@example.org",
      reservedRecipientDomain: "yes",
    });
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
  const attributes = lines.map((line) => JSON.parse(line).attributes ?? JSON.parse(line));
  expect(attributes[0]).toMatchObject({
    providerErrorField: "to",
    deliveryErrorClass: "recipient_refused",
  });
  expect(attributes[1]).toMatchObject({ reservedRecipientDomain: true, emailProvider: "resend" });
  expect(JSON.stringify(lines[2])).not.toContain("person@example.org");
  expect(lines[2]).not.toContain("providerErrorField");
  expect(lines[2]).not.toContain("reservedRecipientDomain");
});
