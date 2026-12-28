import type { OpenGeniRequestOptions } from "../client";
import type {
  AttachedBrowserDevice,
  AttachedBrowserDeviceListResponse,
} from "./attached-browser-types";
import type { AttachedBrowserDeviceListOptions, BrowserInteractionTransport } from "./transport";

export class AttachedBrowserDeviceCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: AttachedBrowserDeviceListOptions = {},
  ): Promise<AttachedBrowserDeviceListResponse> {
    return await this.transport.listAttachedBrowsers(workspaceId, options);
  }

  device(workspaceId: string, deviceId: string): AttachedBrowserDeviceResource {
    return new AttachedBrowserDeviceResource(this.transport, workspaceId, deviceId);
  }
}

export class AttachedBrowserDeviceResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<AttachedBrowserDevice> {
    return await this.transport.getAttachedBrowser(this.workspaceId, this.id, options);
  }
}
