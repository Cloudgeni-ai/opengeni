import { describe, expect, test } from "bun:test";
import { readyEventSourceKey, readyEventSourceRequest } from "@opengeni/contracts";
import {
  slackDirectMessage,
  slackPersonalDeliveryBody,
  slackPersonalDeliveryEvents,
  slackPersonalMessageEvent,
  type SlackPersonalMessage,
} from "../src/domain/event-triggers";

const RECEIVED = new Date("2026-10-23T12:00:00Z");

function envelope(event: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) {
  return {
    type: "event_callback",
    team_id: "T1",
    api_app_id: "A1",
    authorizations: [{ team_id: "T1", user_id: "U_ADA", is_bot: false }],
    event: {
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U_GRACE",
      text: "Hello",
      ts: "1761220800.000100",
      ...event,
    },
    ...rest,
  };
}

const MESSAGE: SlackPersonalMessage = {
  direction: "sent",
  teamId: "T1",
  channelId: "D1",
  kind: "direct",
  userId: "U_ADA",
  userName: "Ada",
  toId: "U_GRACE",
  toName: "Grace",
  sentWithOpengeni: false,
  text: "On my way",
  files: 1,
  ts: "1761220800.000200",
  threadTs: "1761220800.000100",
};

describe("Slack direct message events", () => {
  test("only new messages people write in direct conversations are read", () => {
    expect(slackDirectMessage(envelope())).toMatchObject({
      channelId: "D1",
      kind: "direct",
      authorId: "U_GRACE",
      visibleTo: [{ teamId: "T1", userId: "U_ADA" }],
      teamIds: ["T1"],
      sentWithApp: false,
      sentWithOpengeni: false,
    });
    expect(slackDirectMessage(envelope({ channel_type: "mpim", channel: "G1" }))?.kind).toBe(
      "group",
    );
    expect(slackDirectMessage(envelope({ subtype: "file_share", files: [{}] }))?.files).toBe(1);
    for (const event of [
      { channel_type: "channel", channel: "C1" },
      { subtype: "message_changed" },
      { subtype: "message_deleted" },
      { subtype: "channel_join" },
      { hidden: true },
      { type: "app_mention" },
      { user: undefined },
    ]) {
      expect(slackDirectMessage(envelope(event))).toBeNull();
    }
  });

  test("a bot in the authorizations is never one of the people who can see it", () => {
    const message = slackDirectMessage(
      envelope({}, { authorizations: [{ team_id: "T1", user_id: "U_BOT", is_bot: true }] }),
    );
    expect(message?.visibleTo).toEqual([]);
  });

  test("a message sent with Opengeni's own app is its own event", () => {
    const own = slackDirectMessage(envelope({ bot_profile: { app_id: "A1" } }));
    expect(own).toMatchObject({ sentWithApp: true, sentWithOpengeni: true });
    const other = slackDirectMessage(envelope({ bot_profile: { app_id: "A2" } }));
    expect(other).toMatchObject({ sentWithApp: true, sentWithOpengeni: false });
    expect(
      slackPersonalMessageEvent({ ...MESSAGE, sentWithOpengeni: true }, RECEIVED).actor.kind,
    ).toBe("opengeni");
  });

  test("the event names the conversation, the writer and the thread, and replays from what is stored", () => {
    const event = slackPersonalMessageEvent(MESSAGE, RECEIVED);
    expect(event).toMatchObject({
      externalId: "D1:1761220800.000200",
      type: "message.sent",
      subject: "D1:1761220800.000100",
      summary: "Slack direct message to Grace: On my way",
      actor: { kind: "person", name: "Ada" },
      data: {
        conversation: { id: "D1", type: "direct" },
        user: "U_ADA",
        user_name: "Ada",
        to: "U_GRACE",
        to_name: "Grace",
        text: "On my way",
        in_thread: true,
        ts: "1761220800.000200",
        thread_ts: "1761220800.000100",
        files: 1,
      },
    });
    expect(slackPersonalDeliveryEvents(slackPersonalDeliveryBody(MESSAGE), RECEIVED)).toEqual([
      event,
    ]);
    expect(slackPersonalDeliveryEvents(new TextEncoder().encode("{}"), RECEIVED)).toEqual([]);
  });

  test("its ready key names the Slack connection", () => {
    const request = {
      kind: "slack_personal" as const,
      connectionId: "3f0e2c1a-4f5b-4c6d-8e7f-90a1b2c3d4e5",
    };
    const key = readyEventSourceKey(request);
    expect(key).toBe(`slack-dms:${request.connectionId}`);
    expect(readyEventSourceRequest(key)).toEqual(request);
    expect(readyEventSourceRequest("slack-dms:someone")).toBeNull();
  });
});
