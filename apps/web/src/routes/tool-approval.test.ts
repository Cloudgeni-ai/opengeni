import { describe, expect, test } from "bun:test";
import { OpenGeniApiError } from "@opengeni/sdk";
import { approvalReviewChanged, loadApprovalReview, parsePendingToolCall } from "./tool-approval";

const encode = (value: unknown) => `#${Buffer.from(JSON.stringify(value)).toString("base64url")}`;

describe("tool approval link", () => {
  const call = {
    serverId: "cap-linear",
    toolName: "save_issue",
    arguments: { title: "Ünïcode ✓" },
    operationId: "0b0f3c8e-6f7a-4a8e-9a43-6f1f4a3c2d10",
  };

  test("reads the call the MCP server encoded", () => {
    expect(parsePendingToolCall(encode(call))).toEqual(call);
  });

  test("rejects anything else", () => {
    expect(parsePendingToolCall("")).toBeNull();
    expect(parsePendingToolCall("#not-json")).toBeNull();
    expect(parsePendingToolCall(encode({ ...call, operationId: "x" }))).toBeNull();
    expect(parsePendingToolCall(encode({ ...call, arguments: [] }))).toBeNull();
  });
});

describe("what the approval page shows", () => {
  const identity = { serverId: "cap-linear", toolName: "save_issue" };
  const tool = { definitionDigest: "a".repeat(64), entry: { title: "Save issue" } };
  const client = (answer: (path: string) => unknown) => {
    const paths: string[] = [];
    return {
      paths,
      requestJson: (async (_method: string, path: string) => {
        paths.push(path);
        return answer(path);
      }) as Parameters<typeof loadApprovalReview>[0]["requestJson"],
    };
  };
  const failure = (status: number, code: string) =>
    new OpenGeniApiError(
      status,
      JSON.stringify({ error: { code: "conflict", message: code, details: { code } } }),
    );

  test("names the account the call would use", async () => {
    const review = { tool, account: "ada@work.example" };
    const api = client(() => review);
    expect(await loadApprovalReview(api, "/tools", identity)).toEqual(review);
    expect(api.paths).toEqual(["/tools/approval-review"]);
  });

  test("still works with an API from before it named one", async () => {
    const api = client((path) => {
      if (path.endsWith("/approval-review")) throw failure(404, "not_found");
      return tool;
    });
    expect(await loadApprovalReview(api, "/tools", identity)).toEqual({ tool, account: null });
    const down = client(() => {
      throw failure(503, "unavailable");
    });
    await expect(loadApprovalReview(down, "/tools", identity)).rejects.toMatchObject({
      status: 503,
    });
    expect(down.paths).toHaveLength(1);
    // A missing tool is not an old API: nothing to approve without its account.
    const missing = client(() => {
      throw new OpenGeniApiError(
        404,
        JSON.stringify({ error: { code: "not_found", message: "tool_unavailable" } }),
      );
    });
    await expect(loadApprovalReview(missing, "/tools", identity)).rejects.toMatchObject({
      status: 404,
    });
    expect(missing.paths).toHaveLength(1);
  });

  test("asks again only when the tool or its account changed", () => {
    expect(approvalReviewChanged(failure(409, "tool_definition_stale"))).toBe(true);
    expect(approvalReviewChanged(failure(409, "tool_gateway_approval_required"))).toBe(false);
    expect(approvalReviewChanged(failure(403, "tool_definition_stale"))).toBe(false);
    expect(approvalReviewChanged(new Error("offline"))).toBe(false);
  });
});
