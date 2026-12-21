import { expect, test } from "bun:test";
import {
  withApprovalDisplayTitle,
  withApprovalReviewTitle,
} from "../src/activities/agent-turn/approval-display-title";

const gmail = (toolName: string, args: unknown) => ({
  id: "call-1",
  name: `mcp_gmail__${toolName}`,
  arguments: args,
  display: {
    toolName,
    connector: "Gmail",
    providerDomain: "gmailmcp.googleapis.com",
  },
});

test("a Gmail approval carries the title its review card shows", () => {
  const approval = gmail("batch_modify_messages", {
    messageIds: ["a", "b", "c"],
    addLabelIds: ["TRASH"],
  });
  expect(withApprovalDisplayTitle(approval)).toEqual({
    ...approval,
    display: { ...approval.display, title: "Move 3 messages to Trash" },
  });
  expect(
    (
      withApprovalDisplayTitle(
        gmail(
          "batch_modify_messages",
          JSON.stringify({ messageIds: ["a"], removeLabelIds: ["UNREAD"] }),
        ),
      ) as { display: { title: string } }
    ).display.title,
  ).toBe("Update 1 message");
});

test("Gmail through Nango gets the same title", () => {
  const approval = gmail("batch_modify_messages", { messageIds: ["a"], addLabelIds: ["TRASH"] });
  const nango = { ...approval, display: { ...approval.display, providerDomain: "nango:gmail" } };
  expect((withApprovalDisplayTitle(nango) as { display: { title: string } }).display.title).toBe(
    "Move 1 message to Trash",
  );
});

test("other tools get a readable name; a title the tool set is kept", () => {
  expect(
    (
      withApprovalDisplayTitle({
        id: "call-2",
        name: "mcp_linear__create_issue",
        arguments: { title: "Bug" },
        display: { toolName: "create_issue", connector: "Linear" },
      }) as { display: { title: string } }
    ).display.title,
  ).toBe("Create issue");
  const titled = {
    id: "call-3",
    name: "mcp_m365__x",
    display: { toolName: "x", title: "Save a draft email" },
  };
  expect(withApprovalDisplayTitle(titled)).toBe(titled);
});

test("an approval without display details is left alone", () => {
  const bare = { id: "call-4", name: "shell", arguments: {} };
  expect(withApprovalDisplayTitle(bare)).toBe(bare);
  expect(withApprovalDisplayTitle(null)).toBe(null);
});

test("an approval is named with its saved card's title over the tool's label", () => {
  const titles = new Map([["call-5", "Attach acme/api to this chat"]]);
  const attach = {
    id: "call-5",
    name: "github_repository_attach",
    arguments: '{"repository":"acme/api"}',
    display: { toolName: "github_repository_attach", title: "Github repository attach" },
  };
  const named = withApprovalReviewTitle(attach, titles);
  expect(named).toEqual({
    ...attach,
    display: { ...attach.display, title: "Attach acme/api to this chat" },
  });
  // Then nothing words it again.
  expect(withApprovalDisplayTitle(named)).toBe(named);
  // An SDK approval keys its call by rawItem.callId.
  const sdk = { rawItem: { callId: "call-5" }, display: { toolName: "x" } };
  expect(
    (withApprovalReviewTitle(sdk, titles) as { display: { title: string } }).display.title,
  ).toBe("Attach acme/api to this chat");
  // Another call, or one without display details, is left alone.
  const other = { ...attach, id: "call-6" };
  expect(withApprovalReviewTitle(other, titles)).toBe(other);
  const bare = { id: "call-5", name: "shell" };
  expect(withApprovalReviewTitle(bare, titles)).toBe(bare);
});
