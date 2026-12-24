/**
 * Connect one missing setup connection and come back to `returnPath`: the
 * person's own GitHub or the workspace's GitHub App for GitHub, the ordinary
 * catalog Connect flow for everything else. Shared by Enable and an existing
 * agent's Finish setup.
 */
import { useCallback } from "react";
import type { SetupConnectionState } from "@opengeni/sdk";

import { useAppContext } from "@opengeni/react/app/app-context";
import { useNavigate } from "@opengeni/react/app/lib/navigation";
import { toast } from "@opengeni/react/app/lib/toast";
import { userErrorText } from "@opengeni/react/ui/api-error";

import { catalogConnectHref } from "./enable-setup";

export function useSetupConnect(
  workspaceId: string,
  returnPath: string,
  label: string,
  reload: () => void,
) {
  const { client, connectPersonalGitHub } = useAppContext();
  const navigate = useNavigate();
  return useCallback(
    async (connection: SetupConnectionState) => {
      if (connection.provider === "github.com") {
        // The server says how this viewer connects GitHub: their own GitHub
        // (back to this page and step), or the workspace's GitHub App.
        if (connection.connectVia === "github_personal") {
          await connectPersonalGitHub(workspaceId);
          return;
        }
        try {
          const github = await client.getGitHubApp(workspaceId, { returnPath });
          if (github.status === "bound") {
            reload();
            return;
          }
          if (!github.linkUrl) {
            throw new Error(
              github.configured
                ? "Your account can't connect GitHub here."
                : "GitHub isn't set up on this server.",
            );
          }
          window.location.assign(github.linkUrl);
        } catch (error) {
          toast.error("Couldn't start connecting GitHub", { description: userErrorText(error) });
        }
        return;
      }
      void navigate({
        href: catalogConnectHref(workspaceId, connection.catalogItemId, {
          path: returnPath,
          label,
        }),
      });
    },
    [client, connectPersonalGitHub, label, navigate, reload, returnPath, workspaceId],
  );
}
