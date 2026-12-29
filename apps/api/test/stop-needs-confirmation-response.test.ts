import { describe, expect, test } from "bun:test";
import { StopNeedsConfirmationError } from "@opengeni/db";
import { Hono } from "hono";
import { commandConflictResponse } from "../src/routes/sessions/http-responses";

describe("a stop that would end more than the reply", () => {
  test("answers 409 with the counts the client shows in its confirmation", async () => {
    const app = new Hono();
    app.post("/stop", (c) => commandConflictResponse(c, new StopNeedsConfirmationError(6, 2)));
    const response = await app.request("/stop", { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "stop_needs_confirmation",
      message: expect.stringContaining("6 working sub-chats"),
      details: { subSessionCount: 6, backgroundCommandCount: 2 },
    });
  });
});
