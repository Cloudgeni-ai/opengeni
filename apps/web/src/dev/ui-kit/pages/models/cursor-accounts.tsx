import type { CursorAccount } from "@opengeni/sdk";
import { useState } from "react";
import { RowList } from "@opengeni/react/ui/list-row";
import { ACCOUNT_COLUMNS } from "@/components/models/codex-models";
import { CursorAccountRows } from "@/components/models/cursor-models";

const DAY = 86_400_000;

/** Many Cursor accounts: one signed out, one spent, one turned off, the rest in use. */
function accounts(now: number): CursorAccount[] {
  return Array.from({ length: 22 }, (_, index) => {
    const resetsAt = new Date(now + (20 + (index % 4)) * DAY).toISOString();
    const window = (id: string, usedPercent: number) => ({
      id,
      usedPercent,
      resetsAt,
      status: "unknown",
    });
    return {
      id: `cursor-${index}`,
      scope: "user",
      subject: `cursor-${index}`,
      email: `cursor.account.${index + 1}@example.test`,
      label: null,
      plan: null,
      status: index === 4 ? "needs_relogin" : "active",
      allocatorEnabled: index !== 9,
      models: [{ id: "cursor/composer-2.5", label: "Composer 2.5" }],
      usage: {
        observedAt: new Date(now - 4 * 60_000).toISOString(),
        exhaustedUntil: index === 2 ? resetsAt : null,
        windows: [window("month", index * 2), window("month_other_models", 30 + index * 3)],
      },
    } as unknown as CursorAccount;
  });
}

export function CursorPreview() {
  const [showAll, setShowAll] = useState(false);
  return (
    <RowList label="Model providers" columns={ACCOUNT_COLUMNS} flush>
      <CursorAccountRows
        pool={{
          accounts: accounts(Date.now()),
          loadError: null,
          refresh: async () => undefined,
          showAll,
          setShowAll,
        }}
        onOpen={() => undefined}
      />
    </RowList>
  );
}
