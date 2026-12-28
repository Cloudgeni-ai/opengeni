import type { TimelineGroup } from "../../timeline";

export function timelineGroupKey(group: TimelineGroup): string {
  switch (group.kind) {
    case "item":
      return group.item.kind === "user-message" && group.item.reconciliationKey
        ? group.item.reconciliationKey
        : group.item.id;
    case "activity":
      return group.id;
    case "turn":
      return group.id;
  }
}

export function timelineGroupContainsAuthNeeded(group: TimelineGroup): boolean {
  switch (group.kind) {
    case "item":
      return group.item.kind === "auth-needed";
    case "activity":
      return false;
    case "turn":
      return group.groups.some(timelineGroupContainsAuthNeeded);
  }
}

export function timelineGroupItemIds(group: TimelineGroup): string[] {
  switch (group.kind) {
    case "item":
      return [group.item.id];
    case "activity":
      return [
        ...(group.work?.details ?? []).flatMap(timelineGroupItemIds),
        ...group.items.map((item) => item.id),
      ];
    case "turn":
      return group.groups.flatMap(timelineGroupItemIds);
  }
}
