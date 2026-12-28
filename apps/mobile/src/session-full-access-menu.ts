import {
  activeSessionAccess,
  ADMIN_ACCESS_DURATIONS,
  endsText,
  offersWorkspaceAccess,
  type AdminAccessDuration,
  type SessionAccessReach,
} from "@opengeni/react/session-admin-access-model";
import type { SessionAdminAccess } from "@opengeni/sdk";
import type { MenuAction } from "@/native-menu";

/** Session menu items for full access: where and how long to give it, or turning it off. */
const ACTION = "opengeni.full-access";
const GRANT_PREFIX = `${ACTION}.grant:`;
export const FULL_ACCESS_REVOKE_ACTION = `${ACTION}.revoke`;

/** The time limits for one reach; no limit first in the workspace, where it is the default. */
export function fullAccessDurationActions(reach: SessionAccessReach): MenuAction[] {
  const durations =
    reach === "workspace"
      ? [
          ...ADMIN_ACCESS_DURATIONS.filter((each) => each.value === "none"),
          ...ADMIN_ACCESS_DURATIONS.filter((each) => each.value !== "none"),
        ]
      : ADMIN_ACCESS_DURATIONS;
  return durations.map((each) => ({
    id: `${GRANT_PREFIX}${reach}:${each.value}`,
    title: each.label,
  }));
}

/** What a chosen menu item gives; null for any other item. */
export function fullAccessGrantOf(
  event: string,
): { reach: SessionAccessReach; duration: AdminAccessDuration } | null {
  if (!event.startsWith(GRANT_PREFIX)) return null;
  const [reach, duration] = event.slice(GRANT_PREFIX.length).split(":");
  const known = ADMIN_ACCESS_DURATIONS.find((each) => each.value === duration);
  return known && (reach === "workspace" || reach === "everywhere")
    ? { reach, duration: known.value }
    : null;
}

/** The session menu's full access entry, as the web header's shield and ⋯ menu offer it. */
export function fullAccessMenuAction(state: SessionAdminAccess | null | undefined): MenuAction[] {
  if (!state) return [];
  const access = activeSessionAccess(state);
  const reaches: MenuAction[] = [
    {
      id: `${ACTION}.workspace`,
      title: "In this workspace",
      subactions: fullAccessDurationActions("workspace"),
    },
    {
      id: `${ACTION}.everywhere`,
      title: "Everywhere",
      subactions: fullAccessDurationActions("everywhere"),
    },
  ];
  const choosesReach = offersWorkspaceAccess(state);
  if (!access) {
    return state.canGrant
      ? [
          {
            id: ACTION,
            title: "Give full access",
            image: "checkmark.shield" as MenuAction["image"],
            subactions: choosesReach ? reaches : fullAccessDurationActions("everywhere"),
          },
        ]
      : [];
  }
  const subactions: MenuAction[] = [
    ...(choosesReach
      ? reaches
      : state.canGrant
        ? [
            {
              id: `${ACTION}.change`,
              title: "Change time limit",
              subactions: fullAccessDurationActions(access.reach),
            },
          ]
        : []),
    ...(state.canRevoke
      ? [
          {
            id: FULL_ACCESS_REVOKE_ACTION,
            title: "Turn off full access",
            image: "xmark.shield" as MenuAction["image"],
            attributes: { destructive: true },
          },
        ]
      : []),
  ];
  const name = access.reach === "workspace" ? "Full access here" : "Full access";
  return subactions.length > 0
    ? [
        {
          id: ACTION,
          title: `${name} · ${endsText(access.expiresAt)}`,
          image: "checkmark.shield.fill" as MenuAction["image"],
          subactions,
        },
      ]
    : [];
}
