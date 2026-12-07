import { expect, test } from "bun:test";
import {
  AppBadgesResponse,
  SiteDataCollectionDefinitionRequest,
  type SiteDataBadgeRule,
  SiteSidebarStateResponse,
  UpdateSiteSidebarStateRequest,
} from "../src";

test("a person can mute an app's badge alone; an empty update is still refused", () => {
  expect(UpdateSiteSidebarStateRequest.parse({ badgeMuted: true })).toEqual({ badgeMuted: true });
  expect(UpdateSiteSidebarStateRequest.safeParse({}).success).toBe(false);
  expect(UpdateSiteSidebarStateRequest.parse({ pinned: true })).toEqual({ pinned: true });
});

test("old servers' sidebar state, without badgeMuted, still parses", () => {
  const old = {
    siteId: "3e4ba680-762c-4508-9dd6-c9ffa5af63d7",
    pinned: false,
    pinnedAt: null,
    archived: false,
    archivedAt: null,
  };
  expect(SiteSidebarStateResponse.safeParse(old).success).toBe(true);
});

test("badge rules reuse the query filter language and are optional", () => {
  const base = { name: "work", accessMode: "shared" };
  expect(SiteDataCollectionDefinitionRequest.parse(base)).not.toHaveProperty("badge");
  expect(SiteDataCollectionDefinitionRequest.parse({ ...base, badge: null }).badge).toBeNull();
  const rule: SiteDataBadgeRule = {
    count: {
      where: [
        { field: "request", op: "exists", value: true },
        { field: "handledAt", op: "exists", value: false },
      ],
    },
    dot: true,
  };
  expect(SiteDataCollectionDefinitionRequest.parse({ ...base, badge: rule }).badge).toEqual(rule);
  expect(
    SiteDataCollectionDefinitionRequest.safeParse({
      ...base,
      badge: { count: { where: [{ field: "status", op: "like", value: "x" }] } },
    }).success,
  ).toBe(false);
  expect(
    AppBadgesResponse.parse({
      badges: [
        { appId: "3e4ba680-762c-4508-9dd6-c9ffa5af63d7", count: 3, dot: true, muted: false },
      ],
    }).badges,
  ).toHaveLength(1);
});
