import type {
  InstallPluginRequest,
  InstalledPlugin,
  ListInstalledPluginsResponse,
  PluginPreview,
  PluginUninstallPreview,
  PreviewPluginRequest,
  UninstallPluginRequest,
  UninstallPluginResult,
} from "../types";
import { OrganizationsApi } from "./organizations";

/** Plugin preview, installation and removal. @internal */
export class PluginsApi extends OrganizationsApi {
  async previewPlugin(workspaceId: string, request: PreviewPluginRequest): Promise<PluginPreview> {
    return await this.requestJson<PluginPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/plugins/preview`,
      request,
    );
  }

  async getInstalledPluginDetails(
    workspaceId: string,
    pluginKey: string,
  ): Promise<import("@opengeni/contracts").PluginDiscoveryItem> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/plugins/details`, undefined, {
      pluginKey,
    });
  }

  async listInstalledPlugins(workspaceId: string): Promise<ListInstalledPluginsResponse> {
    return await this.requestJson<ListInstalledPluginsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/plugins`,
    );
  }

  async installPlugin(
    workspaceId: string,
    request: InstallPluginRequest,
  ): Promise<InstalledPlugin> {
    return await this.requestJson<InstalledPlugin>(
      "POST",
      `/v1/workspaces/${workspaceId}/plugins/install`,
      request,
    );
  }

  async previewPluginUninstall(
    workspaceId: string,
    pluginKey: string,
  ): Promise<PluginUninstallPreview> {
    return await this.requestJson<PluginUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/plugins/${encodeURIComponent(pluginKey)}/uninstall-preview`,
    );
  }

  async uninstallPlugin(
    workspaceId: string,
    pluginKey: string,
    request: UninstallPluginRequest,
  ): Promise<UninstallPluginResult> {
    return await this.requestJson<UninstallPluginResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/plugins/${encodeURIComponent(pluginKey)}`,
      request,
    );
  }
}
