import {
  COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER,
  COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER,
  COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER,
  ComputerActionCommand,
  type ComputerActionCommand as ComputerActionCommandValue,
  ComputerActionReceipt,
  type ComputerActionReceipt as ComputerActionReceiptValue,
  ComputerClipboard,
  type ComputerClipboard as ComputerClipboardValue,
  ComputerNativeCommand,
  ComputerNativeReceipt,
  ComputerObservation,
  type ComputerObservation as ComputerObservationValue,
  ComputerOperationReceipt,
  ComputerTarget,
  type ComputerTarget as ComputerTargetValue,
  computerActionDeadlineMs,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import type { BrowserControlClient } from "../browser-control-client";
import { withActionDeadline } from "./action-deadline";
import { parseComputerReference } from "./creation";
import { BrowserControlProtocolError } from "./errors";
import type { ComputerControlFrame, PlacementComputerSessionReference } from "./types";
import { requireOpaqueId, requireToken, requireUuid } from "./value-checks";

export class ComputerControlSessionClient {
  readonly reference: PlacementComputerSessionReference;
  private readonly parent: BrowserControlClient;
  private readonly controlToken: string;
  private readonly viewToken: string;

  constructor(
    parent: BrowserControlClient,
    input: {
      reference: PlacementComputerSessionReference;
      controlToken: string;
      viewToken: string;
    },
  ) {
    this.parent = parent;
    this.reference = parseComputerReference(input.reference);
    this.controlToken = requireToken(input.controlToken, "computer control token");
    this.viewToken = requireToken(input.viewToken, "computer view token");
  }

  async listTargets(): Promise<ComputerTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("targets"),
      token: this.viewToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer targets",
      );
    }
    return data.map((target) => ComputerTarget.parse(target));
  }

  async observe(targetId: string): Promise<ComputerObservationValue> {
    return ComputerObservation.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.targetPath(targetId, "observation"),
        token: this.viewToken,
      }),
    );
  }

  async capture(
    targetId: string,
    options: {
      format?: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
    } = {},
  ): Promise<ComputerControlFrame> {
    const query = new URLSearchParams();
    if (options.format !== undefined) query.set("format", options.format);
    if (options.quality !== undefined) query.set("quality", String(options.quality));
    if (options.maxWidth !== undefined) query.set("maxWidth", String(options.maxWidth));
    if (options.maxHeight !== undefined) query.set("maxHeight", String(options.maxHeight));
    const suffix = query.size > 0 ? `screenshot?${query}` : "screenshot";
    return await this.parent.requestBytesForSession({
      method: "GET",
      path: this.targetPath(targetId, suffix),
      token: this.viewToken,
      expectedFrameEvidence: {
        computerSessionId: this.reference.computerSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targetId: requireOpaqueId(targetId, "computer target id"),
      },
    });
  }

  async readClipboard(): Promise<ComputerClipboardValue> {
    return ComputerClipboard.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path("clipboard"),
        token: this.viewToken,
      }),
    );
  }

  async nativeCall(command: ComputerNativeCommand): Promise<ComputerNativeReceipt> {
    const parsed = ComputerNativeCommand.parse(command);
    if (
      parsed.computerSessionId !== this.reference.computerSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    )
      throw new BrowserControlProtocolError("native call targets another controller binding");
    return ComputerNativeReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("native-calls"),
        token: this.controlToken,
        body: parsed,
      }),
    );
  }

  async action(command: ComputerActionCommandValue): Promise<ComputerActionReceiptValue> {
    const parsed = ComputerActionCommand.parse(command);
    if (
      parsed.computerSessionId !== this.reference.computerSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("computer action targets another controller binding");
    }
    return ComputerActionReceipt.parse(
      await withActionDeadline(
        "computer",
        computerActionDeadlineMs(parsed.action),
        async (timeoutMs) =>
          await this.parent.requestForSession({
            method: "POST",
            // Controllers that predate role stand-ins, unconfirmed input or
            // value commits ignore these parameters.
            path: `${this.path("actions")}?${COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}=1&${COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER}=1&${COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER}=1`,
            token: this.controlToken,
            body: parsed,
            timeoutMs,
          }),
      ),
    );
  }

  async receipt(operationId: string): Promise<ComputerOperationReceipt> {
    return ComputerOperationReceipt.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`operations/${requireUuid(operationId, "operation id")}`),
        token: this.viewToken,
      }),
    );
  }

  async heartbeat(): Promise<void> {
    const data = await this.parent.requestForSession({
      method: "POST",
      path: this.path("heartbeat"),
      token: this.controlToken,
      body: {},
    });
    if (!isRecord(data) || data.alive !== true) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer heartbeat",
      );
    }
  }

  private path(suffix: string): string {
    return `/v1/computer-sessions/${this.reference.computerSessionId}/${suffix}`;
  }

  private targetPath(targetId: string, suffix?: string): string {
    const base = this.path(
      `targets/${encodeURIComponent(requireOpaqueId(targetId, "computer target id"))}`,
    );
    return suffix ? `${base}/${suffix}` : base;
  }
}
