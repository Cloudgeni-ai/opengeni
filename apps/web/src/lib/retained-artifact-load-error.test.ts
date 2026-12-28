import { describe, expect, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";

import { ApiError } from "../api";
import { retainedArtifactLoadErrorPresentation } from "@opengeni/react/app/lib/retained-artifact-load-error";

const unavailableCopy = {
  title: "Artifact unavailable",
  description:
    "This file isn't available. It may have been removed, or you may not have access to it.",
};

function assertNoRawApiPhrasing(presentation: { title: string; description: string }) {
  const serialized = JSON.stringify(presentation);
  expect(serialized).not.toContain("Opengeni API");
  expect(serialized).not.toContain("API 404");
  expect(serialized).not.toContain("artifact not found");
}

describe("retained artifact load error presentation", () => {
  test("explains someone else's private file only from the typed private answer", () => {
    const privateBody = JSON.stringify({
      artifactId: "22222222-2222-4222-8222-222222222222",
      available: false,
      reason: "private",
    });
    const privateFile = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(403, privateBody, { correlationId: "corr-private" }),
    );
    expect(privateFile.title).toBe("This file is private");
    expect(privateFile.description).toContain("Ask them to share it with the workspace.");
    expect(privateFile.retryable).toBe(false);
    expect(privateFile.supportReference).toBe("corr-private");
    expect(retainedArtifactLoadErrorPresentation(new ApiError(403, privateBody)).title).toBe(
      "This file is private",
    );
    // The same body on any other status, or a different reason, stays unavailable.
    expect(
      retainedArtifactLoadErrorPresentation(new OpenGeniApiError(404, privateBody)).title,
    ).toBe(unavailableCopy.title);
    expect(
      retainedArtifactLoadErrorPresentation(
        new OpenGeniApiError(403, JSON.stringify({ available: false, reason: "deleted" })),
      ).title,
    ).toBe(unavailableCopy.title);
  });

  test("says that a file was deleted only from the typed deleted answer", () => {
    // As the SDK builds it from the response, which drops any other text.
    const deletedBody = JSON.stringify({
      available: false,
      artifactId: "22222222-2222-4222-8222-222222222222",
      reason: "deleted",
    });
    expect(
      retainedArtifactLoadErrorPresentation(
        new OpenGeniApiError(404, deletedBody, { correlationId: "corr-deleted", mutation: false }),
      ),
    ).toEqual({
      title: "This file was deleted",
      description: "It can't be opened anymore.",
      retryable: false,
      // Nothing went wrong, so there is nothing to give support.
      supportReference: null,
    });
    expect(
      retainedArtifactLoadErrorPresentation(
        new OpenGeniApiError(404, JSON.stringify({ error: { message: "artifact not found" } })),
      ).title,
    ).toBe(unavailableCopy.title);
  });

  test("treats 403 and 404 as the same unavailable copy without retry", () => {
    const forbidden = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(403, JSON.stringify({ error: { message: "forbidden" } }), {
        correlationId: "corr-403",
      }),
    );
    const missing = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(404, JSON.stringify({ error: { message: "artifact not found" } }), {
        correlationId: "corr-404",
      }),
    );

    expect(forbidden.title).toBe(unavailableCopy.title);
    expect(forbidden.description).toBe(unavailableCopy.description);
    expect(forbidden.retryable).toBe(false);
    expect(missing.title).toBe(forbidden.title);
    expect(missing.description).toBe(forbidden.description);
    expect(missing.retryable).toBe(false);
    expect(forbidden.supportReference).toBe("corr-403");
    expect(missing.supportReference).toBe("corr-404");
    assertNoRawApiPhrasing(forbidden);
    assertNoRawApiPhrasing(missing);
  });

  test("covers malformed ids and valid missing UUIDs as not-found", () => {
    const malformed = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(404, JSON.stringify({ error: { message: "artifact not found" } })),
    );
    const missingUuid = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(404, JSON.stringify({ error: { message: "artifact not found" } })),
    );
    expect(malformed).toEqual({
      ...unavailableCopy,
      retryable: false,
      supportReference: null,
    });
    expect(missingUuid).toEqual(malformed);
  });

  test("keeps retry for network and server failures", () => {
    expect(retainedArtifactLoadErrorPresentation(new TypeError("Failed to fetch"))).toEqual({
      title: "Couldn't load this file",
      description: "The app could not reach Opengeni. Check your connection and try again.",
      retryable: true,
      supportReference: null,
    });

    const server = retainedArtifactLoadErrorPresentation(
      new OpenGeniApiError(503, JSON.stringify({ error: { message: "unavailable" } }), {
        correlationId: "corr-503",
        retryable: true,
      }),
    );
    expect(server.retryable).toBe(true);
    expect(server.title).toBe("Couldn't load this file");
    expect(server.supportReference).toBe("corr-503");
    assertNoRawApiPhrasing(server);
  });

  test("does not retry the local unavailable sentinel or generic errors", () => {
    expect(
      retainedArtifactLoadErrorPresentation(new Error("This artifact is no longer available.")),
    ).toEqual({
      ...unavailableCopy,
      retryable: false,
      supportReference: null,
    });

    expect(
      retainedArtifactLoadErrorPresentation(new Error("Artifact could not be loaded.")),
    ).toEqual({
      ...unavailableCopy,
      retryable: false,
      supportReference: null,
    });
  });

  test("does not expose ApiError body text", () => {
    const presentation = retainedArtifactLoadErrorPresentation(
      new ApiError(404, '{"error":{"message":"artifact not found"}}'),
    );
    expect(presentation).toEqual({
      ...unavailableCopy,
      retryable: false,
      supportReference: null,
    });
    assertNoRawApiPhrasing(presentation);
  });
});
