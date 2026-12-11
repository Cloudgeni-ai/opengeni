import { describe, expect, test } from "bun:test";
import type { Observability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";

import { startEditableArtifactPdfConverter } from "../src/editable-artifact-pdf-converter-service";

function fakeObservability() {
  const errors: string[] = [];
  const observability = {
    info() {},
    warn() {},
    error(_message: string, fields?: Record<string, unknown>) {
      errors.push(String(fields?.errorCode));
    },
    incrementCounter() {},
  } as unknown as Observability;
  return { observability, errors };
}

describe("control worker PDF conversion service", () => {
  test("stays off unless the deployment offers PDF", () => {
    const { observability, errors } = fakeObservability();
    expect(
      startEditableArtifactPdfConverter({
        settings: testSettings({ artifactPdfConversionDeployed: false }),
        observability,
        environment: { OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL: "postgres://x@127.0.0.1/x" },
      }),
    ).toBeNull();
    expect(errors).toEqual([]);
  });

  test("reports, and never throws, when it is offered but cannot run", async () => {
    const missingLogin = fakeObservability();
    expect(
      startEditableArtifactPdfConverter({
        settings: testSettings({ artifactPdfConversionDeployed: true }),
        observability: missingLogin.observability,
        environment: {},
      }),
    ).toBeNull();
    expect(missingLogin.errors).toEqual(["artifact_pdf_converter_database_url_missing"]);

    const missingLibreOffice = fakeObservability();
    const handle = startEditableArtifactPdfConverter({
      settings: testSettings({ artifactPdfConversionDeployed: true }),
      observability: missingLibreOffice.observability,
      environment: { OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL: "postgres://x@127.0.0.1/x" },
      libreOffice: { sofficePath: "/nonexistent/soffice" },
    });
    expect(handle).not.toBeNull();
    await handle!.close();
    expect(missingLibreOffice.errors).toEqual(["artifact_pdf_converter_libreoffice_missing"]);
  });
});
