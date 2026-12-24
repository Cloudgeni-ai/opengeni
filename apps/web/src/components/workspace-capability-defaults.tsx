import { resolveWorkspaceSessionToolDefaults } from "@opengeni/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { Switch } from "@opengeni/react/ui/switch";
import { useAppContext } from "@opengeni/react/app/app-context";
import { builtInMcpCapability } from "@opengeni/react/app/lib/session-capabilities";

/**
 * Settings > General > "Use connected tools automatically": new sessions start
 * with every connected app, including ones connected later. Off keeps today's
 * connected apps as a fixed list. Saves on change.
 */
export function ConnectedAppsDefaultRow({
  workspaceId,
  canManage,
}: {
  workspaceId: string;
  canManage: boolean;
}) {
  const context = useAppContext();
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId);
  const configured = resolveWorkspaceSessionToolDefaults(workspace?.settings);
  const inherit =
    configured?.mcpServerIds !== undefined ? configured.inheritConnectedMcpServers === true : true;
  const mcpServerIds =
    configured?.mcpServerIds ?? context.toolMcpServers.map((server) => server.id);
  const [saving, setSaving] = useState(false);

  async function save(next: boolean) {
    if (!canManage || saving) return;
    const invocation = context.captureWorkspaceInvocation(workspaceId);
    if (!invocation) return;
    setSaving(true);
    try {
      const connected = context.toolMcpServers
        .filter((server) => !builtInMcpCapability(server))
        .map((server) => server.id);
      // Built-in selections are kept; turning it off freezes today's connected apps.
      const nextIds = next ? mcpServerIds : [...new Set([...mcpServerIds, ...connected])];
      const updated = await context.updateWorkspaceSettings(workspaceId, {
        sessionToolDefaults: {
          mcpServerIds: [...nextIds].sort(),
          inheritConnectedMcpServers: next,
        },
      });
      if (updated && context.ownsWorkspaceInvocation(workspaceId, invocation)) {
        toast.success(
          next
            ? "New sessions start with your connected tools"
            : "New sessions start with today's connected tools only",
        );
      }
    } catch {
      if (context.ownsWorkspaceInvocation(workspaceId, invocation))
        toast.error("Couldn't update connected tools for new sessions");
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingRow
      label="Use connected tools automatically"
      description="New sessions start with every connected tool, including ones connected later. Off keeps today's tools only. People can still change tools in a session."
      control={
        <Switch
          checked={inherit}
          pending={saving}
          disabled={!canManage}
          disabledReason={canManage ? undefined : "Only workspace admins can change this."}
          onCheckedChange={(next) => void save(next)}
        />
      }
    />
  );
}
