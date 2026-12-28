import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SITE_PUBLISH_NOTICE_CODES,
  SitePublishWarningFix,
  UpsertSitePublicationRequest,
  type AccessGrant,
  type SitePublication,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { getSitePublication, SiteDataError } from "@opengeni/db";
import * as z4 from "zod/v4";
import { ApiHttpError } from "../http/api-error";
import { contractToolInput } from "./contract-input";
import { siteDataHttpError } from "../routes/site-data";
import { siteSqlHttpError } from "../routes/site-sql";
import { applySitePublishWarningFix, SiteFixTargetMissing } from "../site-publishing/readiness";
import { SiteSqlError } from "../site-sql/access";
import {
  requireSiteManager,
  requireSitesDomain,
  resolveSiteManagement,
  runSitePublishing,
  siteHostnameAvailability,
  sitePublicationView,
  sitePublishingError,
  upsertSitePublicationForManager,
} from "../site-publishing/service";
import { isToolRefusal, markToolRefusal } from "./tool-refusal";

type JsonResult = (value: unknown) => {
  content: Array<{ type: "text"; text: string }>;
};

const SiteIdInput = z4.string().uuid().describe("The app (published artifact) id.");

/** What people outside the workspace may do, stated in every publication answer. */
export const SITE_AUDIENCE_RULES =
  "Workspace members may use everything the app declares, within what they may do in the workspace, and are never limited by app limits. People outside the workspace (invited people and public visitors) get only the app's own data: app data (by each collection's access mode, and its guest access for anonymous visitors), app SQL named queries their audience allows, and the page. They never get workspace tools or subscription-billed models, and their assistant use counts toward the app limit.";

const SIGN_IN_EXPECTED =
  "Visitors sign in before the app opens: that sign-in page is expected on this deployment, not a broken link, so tell the person when you share the link.";

/** A publication as the agent tools answer it: the audience rules and what to fix next. */
export function publicationAnswer(publication: SitePublication) {
  const fixable = publication.warnings.some(
    (warning) => !SITE_PUBLISH_NOTICE_CODES.has(warning.code),
  );
  const signInRequired = publication.warnings.some(
    (warning) => warning.code === "public_sign_in_required",
  );
  const steps = [
    ...(fixable
      ? [
          "Fix these readiness warnings before sharing the app: apply a warning's fix with app_publication_apply_fix, or change the page, collection or query yourself, then read the publication again.",
        ]
      : signInRequired
        ? ["Nothing to fix."]
        : []),
    ...(signInRequired ? [SIGN_IN_EXPECTED] : []),
  ];
  return {
    ...publication,
    audienceRules: SITE_AUDIENCE_RULES,
    ...(steps.length > 0 ? { nextStep: steps.join("\n") } : {}),
  };
}

const appPublicationGetInput = { siteId: SiteIdInput };

const appPublicationUpdateInput = contractToolInput(
  z4.object({ siteId: SiteIdInput, ...UpsertSitePublicationRequest.shape }),
);

const appPublicationApplyFixInput = contractToolInput(
  z4.object({ siteId: SiteIdInput, fix: SitePublishWarningFix }),
);

const appHostnameCheckInput = {
  label: z4.string().min(1).max(63).describe("Hostname label, e.g. team-crm."),
  siteId: SiteIdInput.optional().describe("The app that would use it (its own label is free)."),
};

/**
 * First-party tools for publishing a Site on its own hostname. They act with
 * the agent's own authority: only a Site's managers (its owner, a workspace
 * admin, or an agent acting for one) read or change its publication, and
 * only a workspace admin changes its limits. Takedown stays with people.
 */
export function registerSitePublicationTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  authorize: () => Promise<void>,
  json: JsonResult,
): void {
  const call =
    <A>(fn: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      await authorize();
      try {
        return json(await runSitePublishing(() => fn(args)));
      } catch (error) {
        if (!(error instanceof ApiHttpError)) throw error;
        const envelope = {
          error: { code: error.code, message: error.message, details: error.details ?? {} },
        };
        const result = {
          content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
          structuredContent: envelope,
          isError: true as const,
        };
        return isToolRefusal(error) ? markToolRefusal(result) : result;
      }
    };

  server.registerTool(
    "app_publication_get",
    {
      description:
        "Read how an app is published on its own hostname: its URL, access (members, invited, public), status, embedded agent, limits, open abuse reports, usage and readiness warnings (what won't work for its audience, each with a suggestion and an optional safe fix). Returns published: false for an app that has never been published. Only the app's managers can use it.",
      inputSchema: appPublicationGetInput,
    },
    call(async ({ siteId }: { siteId: string }) => {
      requireSitesDomain(deps.settings);
      const management = await resolveSiteManagement(deps, grant, siteId);
      requireSiteManager(management);
      const publication = await getSitePublication(deps.db, management.scope, management.record.id);
      return publication
        ? {
            published: true,
            publication: publicationAnswer(
              await sitePublicationView(deps, management.scope, publication),
            ),
          }
        : { published: false, siteId };
    }),
  );

  server.registerTool(
    "app_publication_update",
    {
      description:
        "Publish an app on its own hostname (https://<label>.<sites domain>/), or change its publication. The app must be shared with the workspace. access: members (workspace members sign in), invited (members and invitedEmails), public (anyone; may be off on this deployment). status: \"unpublished\" stops serving it and keeps its hostname. Audience rules: people outside the workspace (invited and public) get only the app's own data (app data, app SQL named queries and the page), never workspace tools or subscription models; for invited or public apps build on app data, app SQL and the page, and set collection guest access and query audiences to match. The answer lists readiness warnings: fix them before sharing (app_publication_apply_fix applies a safe fix). The agent's use by people outside the workspace counts toward the app limit ($10 a month by default); members are never limited. Changing limitProfile or giving the agent workspace tools (agent.tools, for members only) needs a workspace admin; agent.guestTools is retired and ignored. Public puts the app on the internet; make an app public only when the person asked for it.",
      inputSchema: appPublicationUpdateInput,
    },
    call(async ({ siteId, ...rest }: { siteId: string } & Record<string, unknown>) => {
      const request = UpsertSitePublicationRequest.safeParse(rest);
      if (!request.success)
        throw sitePublishingError(
          400,
          "validation_failed",
          "site_invalid_request",
          request.error.issues
            .slice(0, 3)
            .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
            .join("; "),
        );
      // An agent started from a Site page (or acting in a turn one sent) is refused.
      const management = await resolveSiteManagement(deps, grant, siteId, { mutate: true });
      return publicationAnswer(
        (await upsertSitePublicationForManager(deps, grant, management, request.data)).publication,
      );
    }),
  );

  server.registerTool(
    "app_publication_apply_fix",
    {
      description:
        "Apply the safe fix of an app publication readiness warning (the warning's fix object): set an app data collection's guest access, or an app SQL named query's audience. Everything else about the collection or query stays as it is. Returns the publication with fresh warnings. Only the app's managers can use it.",
      inputSchema: appPublicationApplyFixInput,
    },
    call(async ({ siteId, fix }: { siteId: string; fix: unknown }) => {
      requireSitesDomain(deps.settings);
      const parsed = SitePublishWarningFix.safeParse(fix);
      if (!parsed.success)
        throw sitePublishingError(400, "validation_failed", "site_invalid_request", "Invalid fix");
      const management = await resolveSiteManagement(deps, grant, siteId, { mutate: true });
      requireSiteManager(management);
      const publication = await getSitePublication(deps.db, management.scope, management.record.id);
      if (!publication)
        throw sitePublishingError(
          404,
          "not_found",
          "site_not_published",
          "This app is not published",
        );
      try {
        await applySitePublishWarningFix(
          deps,
          grant,
          management.scope,
          management.record.id,
          parsed.data,
        );
      } catch (error) {
        if (error instanceof SiteFixTargetMissing)
          throw sitePublishingError(404, "not_found", "site_fix_target_missing", error.message);
        if (error instanceof SiteDataError) throw siteDataHttpError(error);
        if (error instanceof SiteSqlError) throw siteSqlHttpError(error);
        throw error;
      }
      return publicationAnswer(await sitePublicationView(deps, management.scope, publication));
    }),
  );

  server.registerTool(
    "app_hostname_check",
    {
      description:
        "Check whether a hostname label is valid and free for an app (labels are unique across all workspaces; a released label is held for 30 days).",
      inputSchema: appHostnameCheckInput,
    },
    call(async ({ label, siteId }: { label: string; siteId?: string | undefined }) => {
      requireSitesDomain(deps.settings);
      return await siteHostnameAvailability(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        label.toLowerCase(),
        siteId ?? null,
      );
    }),
  );
}
