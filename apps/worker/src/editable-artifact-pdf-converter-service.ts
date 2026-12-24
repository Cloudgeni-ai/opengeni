import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { assertDatabaseUrl, dbSearchPath, type Settings } from "@opengeni/config";
import {
  createDb,
  databasePoolOptions,
  PostgresEditableArtifactMaterializationRepository,
  type DbClient,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { createObjectStorage, createObjectStorageBoundedPorts } from "@opengeni/storage";

import { speakerMemory } from "./activities/recording-memory";
import {
  EditableArtifactPdfConverter,
  createLibreOfficePdfConverter,
  libreOfficePdfConversionAvailable,
  type LibreOfficePdfConverterOptions,
} from "./editable-artifact-pdf-converter";
import { UnsafeDatabaseRolePostureError } from "./readiness-checks";

/** The materializer's dedicated login; the conversion settles its jobs. */
export const EDITABLE_ARTIFACT_PDF_CONVERTER_DATABASE_URL_ENV =
  "OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_URL";

const MATERIALIZATION_KEY_PREFIX = "editable-artifacts/materializations/v1/sha256/";
const STARTUP_RETRY_MS = 30_000;

export type EditableArtifactPdfConverterHandle = Readonly<{ close(): Promise<void> }>;

/**
 * Starts the control worker's PDF conversion loop when this deployment offers
 * PDF export. It never blocks or fails worker startup: a missing login,
 * LibreOffice or object storage, or an unsafe database role, is logged as an
 * error and the loop stays off (PDF jobs then wait for a worker that has them).
 */
export function startEditableArtifactPdfConverter(
  input: Readonly<{
    settings: Settings;
    observability: Observability;
    environment?: NodeJS.ProcessEnv;
    libreOffice?: LibreOfficePdfConverterOptions;
  }>,
): EditableArtifactPdfConverterHandle | null {
  const { settings, observability } = input;
  if (!settings.artifactPdfConversionDeployed) return null;
  const databaseUrl = (input.environment ?? process.env)[
    EDITABLE_ARTIFACT_PDF_CONVERTER_DATABASE_URL_ENV
  ]?.trim();
  if (!databaseUrl) {
    reportUnavailable(observability, "artifact_pdf_converter_database_url_missing");
    return null;
  }
  const abort = new AbortController();
  let client: DbClient | null = null;
  const running = (async () => {
    if (!(await libreOfficePdfConversionAvailable(input.libreOffice))) {
      reportUnavailable(observability, "artifact_pdf_converter_libreoffice_missing");
      return;
    }
    const objectStorage = createObjectStorage(settings);
    if (!objectStorage) {
      reportUnavailable(observability, "artifact_pdf_converter_object_storage_missing");
      return;
    }
    const searchPath = dbSearchPath(settings);
    assertDatabaseUrl(databaseUrl, EDITABLE_ARTIFACT_PDF_CONVERTER_DATABASE_URL_ENV);
    client = createDb(databaseUrl, {
      serviceName: "artifact-pdf-converter",
      ...(searchPath ? { searchPath } : {}),
      ...(settings.rlsStrategy ? { rlsStrategy: settings.rlsStrategy } : {}),
      ...databasePoolOptions(settings),
      // One conversion at a time, so never two queries at once.
      max: 1,
    });
    const db = client.db;
    for (;;) {
      try {
        const { assertDedicatedMaterializerDatabaseRole } =
          await import("./editable-artifact-materializer-service");
        await assertDedicatedMaterializerDatabaseRole(db);
        break;
      } catch (error) {
        if (error instanceof UnsafeDatabaseRolePostureError) {
          reportUnavailable(observability, "artifact_pdf_converter_unsafe_database_role");
          return;
        }
        observability.warn("PDF conversion is waiting for its database", {
          errorClass: error instanceof Error ? error.name : "UnknownError",
          errorCode: "artifact_pdf_converter_database_unavailable",
          origin: "worker",
          outcome: "retry",
        });
        if (!(await sleep(STARTUP_RETRY_MS, abort.signal))) return;
      }
    }
    const objects = createObjectStorageBoundedPorts(objectStorage, {
      keyPrefix: MATERIALIZATION_KEY_PREFIX,
    });
    const converter = new EditableArtifactPdfConverter(
      {
        store: new PostgresEditableArtifactMaterializationRepository(db, {
          ...(settings.dbSchema.trim() ? { dataSchema: settings.dbSchema.trim() } : {}),
        }),
        objects,
        converter: createLibreOfficePdfConverter(input.libreOffice),
        // The budget the meeting aligner and speaker models share, so a
        // conversion waits for them instead of the pod running out of memory.
        memory: speakerMemory,
        logger: {
          warn(message, attributes) {
            observability.warn(message, {
              errorClass: attributes.errorClass ?? "UnknownError",
              errorCode: `artifact_pdf_converter_${attributes.code ?? "failed"}`,
              origin: "worker",
              outcome: attributes.code ?? "unknown",
            });
          },
        },
        metrics: {
          increment(outcome) {
            observability.incrementCounter({
              name: "opengeni_artifact_pdf_conversions_total",
              help: "Editable artifact PDF conversion attempts by closed outcome.",
              labels: { outcome },
            });
          },
        },
      },
      {
        owner: `control-pdf:${hostname().slice(0, 128)}:${process.pid}:${randomUUID()}`,
      },
    );
    observability.info("PDF conversion of document and presentation exports started", {
      origin: "worker",
    });
    await converter.run(abort.signal);
  })().catch((error: unknown) => {
    observability.error("PDF conversion stopped unexpectedly", {
      error,
      errorCode: "artifact_pdf_converter_stopped",
      origin: "worker",
    });
  });
  return Object.freeze({
    async close() {
      abort.abort();
      await running;
      await (client as DbClient | null)?.close();
    },
  });
}

function reportUnavailable(observability: Observability, errorCode: string): void {
  observability.error(
    "PDF export is offered but this control worker cannot convert; PDF exports wait for a worker that can",
    { errorCode, origin: "worker" },
  );
}

async function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
