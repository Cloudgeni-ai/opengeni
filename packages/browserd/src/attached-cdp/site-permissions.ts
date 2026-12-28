import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import type { AttachedBrowserBridgeError } from "../attached-bridge";
import { PERMISSION_OPENED_TABS_ONLY } from "../cdp-driver/permissions";

// The site permissions Chrome lets an extension set, by the descriptor names
// `Browser.setPermission` carries, as the extension's `permissions.set` names
// them. The others it cannot set.
export const ATTACHED_SITE_PERMISSIONS = new Map([
  ["camera", "camera"],
  ["microphone", "microphone"],
  ["geolocation", "geolocation"],
  ["notifications", "notifications"],
]);

export const SITE_PERMISSION_UNSUPPORTED =
  "In the person's own Chrome, only camera, microphone, geolocation and notifications permissions can be set.";

export const SITE_PERMISSIONS_OUTDATED =
  "The browser extension in the person's Chrome is too old to set site permissions; Chrome updates it on its own.";

const SITE_PERMISSION_CONSENT_REQUIRED =
  "The person must allow site permissions once in their Chrome first. A tab asking them to is open there; ask them to allow it, then try again.";

const SITE_PERMISSION_CONSENT_DECLINED =
  "The person has not allowed site permissions in their Chrome. Ask them to allow it in the browser extension's popup, then try again.";

export const SITE_PERMISSION_TAB_CHANGED =
  "The tab left this site before the permission was set; observe the tab again.";

const SITE_PERMISSION_UNSUPPORTED_SITE =
  "In the person's own Chrome, permissions can be set only for http and https sites with a plain host name or IP address.";

const SITE_PERMISSION_LIMIT_REACHED =
  "Agents have already set 1,000 site permissions in the person's Chrome; set ones no longer needed back to prompt, or ask the person to remove some in the extension's popup.";

const SITE_PERMISSION_REFUSED =
  "The browser extension in the person's Chrome refused this permission request; nothing was set.";

/** What the agent is told when the extension does not set a permission.
 * Anything else (Chrome's own refusal, a lost connection) is reported as for
 * any other command. */
export function sitePermissionRefusal(error: AttachedBrowserBridgeError): Error {
  // The extension could not read the request: nothing reached Chrome.
  if (error.code === "invalid_request")
    return new InteractionDefiniteDriverError("invalid_action", SITE_PERMISSION_REFUSED);
  if (error.code !== "driver_rejected") return error;
  switch (error.extensionCode) {
    case "consent_required":
      return new InteractionDefiniteDriverError(
        "permission_denied",
        SITE_PERMISSION_CONSENT_REQUIRED,
      );
    case "consent_declined":
      return new InteractionDefiniteDriverError(
        "permission_denied",
        SITE_PERMISSION_CONSENT_DECLINED,
      );
    case "not_opened_by_agent":
      return new InteractionDefiniteDriverError("permission_denied", PERMISSION_OPENED_TABS_ONLY);
    case "tab_changed":
      return new InteractionDefiniteDriverError(
        "document_stale",
        SITE_PERMISSION_TAB_CHANGED,
        true,
      );
    case "unsupported_site":
      return new InteractionDefiniteDriverError("unsupported", SITE_PERMISSION_UNSUPPORTED_SITE);
    case "limit_reached":
      return new InteractionDefiniteDriverError("invalid_action", SITE_PERMISSION_LIMIT_REACHED);
    default:
      return error;
  }
}
