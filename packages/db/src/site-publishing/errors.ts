export type SitePublishingErrorCode =
  | "not_found"
  | "taken"
  | "held"
  | "reserved"
  | "conflict"
  | "forbidden"
  | "validation";

export class SitePublishingError extends Error {
  constructor(
    readonly code: SitePublishingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SitePublishingError";
  }
}

export type SitePublicationAccess = "members" | "invited" | "public";

export type SitePublicationStatusValue = "active" | "unpublished" | "suspended";

export type SiteSuspendedBy = "owner" | "admin" | "platform";

/** Public `standard` retains the stored spelling `free` for previous-release readers. */
export type SiteLimitProfileKindValue = "standard" | "free" | "credits" | "unlimited" | "custom";

export type SiteViewerKindValue = "member" | "invited" | "user";
