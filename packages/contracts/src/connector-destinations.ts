import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

export const ConnectorDocumentDestinationAuthority = /* @__PURE__ */ defineSchema(() =>
  z.enum(["organization", "workspace", "personal"]),
);
export type ConnectorDocumentDestinationAuthority = z.infer<
  typeof ConnectorDocumentDestinationAuthority
>;

export const ConnectorDocumentDestinationSelection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    authorityKind: ConnectorDocumentDestinationAuthority,
    collectionId: primitives.nullableUuid.default(null),
  }),
);
export type ConnectorDocumentDestinationSelection = z.infer<
  typeof ConnectorDocumentDestinationSelection
>;

export const ConnectorDocumentDestination = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      authorityKind: ConnectorDocumentDestinationAuthority,
      authorityAccountId: primitives.uuid,
      authorityWorkspaceId: primitives.nullableUuid,
      authoritySubjectId: primitives.string.trim().min(1).max(1024).nullable(),
      collectionId: primitives.nullableUuid.default(null),
    })
    .superRefine((destination, context) => {
      if (destination.authorityKind === "organization") {
        if (destination.authorityWorkspaceId !== null || destination.authoritySubjectId !== null) {
          context.addIssue({
            code: "custom",
            message:
              "organization connector destinations cannot bind workspace or subject authority",
          });
        }
        return;
      }
      if (destination.authorityWorkspaceId === null) {
        context.addIssue({
          code: "custom",
          message: "workspace and personal connector destinations require workspace authority",
        });
      }
      if (destination.authorityKind === "workspace" && destination.authoritySubjectId !== null) {
        context.addIssue({
          code: "custom",
          message: "workspace connector destinations cannot bind subject authority",
        });
      }
      if (destination.authorityKind === "personal" && destination.authoritySubjectId === null) {
        context.addIssue({
          code: "custom",
          message: "personal connector destinations require immutable subject authority",
        });
      }
    }),
);
export type ConnectorDocumentDestination = z.infer<typeof ConnectorDocumentDestination>;

export function bindConnectorDocumentDestination(
  selection: ConnectorDocumentDestinationSelection,
  context: { accountId: string; workspaceId: string; initiatingSubjectId: string },
): ConnectorDocumentDestination {
  return ConnectorDocumentDestination.parse({
    authorityKind: selection.authorityKind,
    authorityAccountId: context.accountId,
    authorityWorkspaceId: selection.authorityKind === "organization" ? null : context.workspaceId,
    authoritySubjectId: selection.authorityKind === "personal" ? context.initiatingSubjectId : null,
    collectionId: selection.collectionId,
  });
}

export function connectorDestinationDocumentAuthority(destination: ConnectorDocumentDestination): {
  authorityKind: ConnectorDocumentDestinationAuthority;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
} {
  return {
    authorityKind: destination.authorityKind,
    authorityWorkspaceId: destination.authorityWorkspaceId,
    authoritySubjectId: destination.authoritySubjectId,
  };
}

export function connectorDocumentDestinationCollectionId(
  destination: ConnectorDocumentDestination,
  defaultCollectionId: string,
): string {
  return destination.collectionId ?? primitives.uuid.parse(defaultCollectionId);
}
