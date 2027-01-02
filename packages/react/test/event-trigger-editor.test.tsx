import { expect, test } from "bun:test";

import type { EventSource } from "@opengeni/sdk";

import { EventTriggerEditor } from "../src/automations";
import { registerDom, renderComponent } from "./render-hook";

registerDom();

const source = {
  id: "8f0c2a4e-0d55-4b8e-9d55-1a2b3c4d5e6f",
  workspaceId: "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
  kind: "slack_personal",
  adapter: null,
  format: null,
  name: "Slack (your DMs)",
  ownerSubjectId: "user:owner",
  visibility: "private",
  status: "active",
  statusReason: null,
  statusReasonCode: null,
  statusReasonDetail: null,
  webhookUrl: null,
  awaitingSigningSecret: false,
  mcp: null,
  lastDeliveryAt: null,
  createdAt: "2027-01-02T10:00:00.000Z",
  updatedAt: "2027-01-02T10:00:00.000Z",
} as EventSource;

async function shown(chosen: EventSource): Promise<string> {
  const view = await renderComponent(
    <EventTriggerEditor
      value={{
        key: "one",
        sourceId: chosen.id,
        eventTypes: ["message.received"],
        conditions: [],
        includeOwnEvents: false,
        argumentsText: "",
      }}
      onChange={() => undefined}
      onRemove={() => undefined}
      index={0}
      sources={[chosen]}
      eventTypes={{ status: "ready", eventTypes: [] }}
    />,
  );
  const text = view.container.textContent ?? "";
  await view.unmount();
  return text;
}

test("a chosen source that can't deliver says why without opening the menu", async () => {
  expect(await shown(source)).not.toContain("Reconnect");
  expect(
    await shown({
      ...source,
      status: "blocked",
      statusReason: "Reconnect Slack to keep your direct messages coming",
      statusReasonCode: "reconnect",
    }),
  ).toContain("Reconnect Slack to keep its events coming.");
});
