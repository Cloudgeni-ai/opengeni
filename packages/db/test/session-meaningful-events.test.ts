import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import {
  MEANINGFUL_SESSION_EVENT_TYPES,
  childLifecycleEvidenceCandidatesSql,
  meaningfulSessionEventSql,
} from "../src/session-meaningful-events";

describe("meaningful event frontier contract", () => {
  test("lifecycle evidence bounds indexed candidates before inspecting oversized payloads", () => {
    const query = new PgDialect().sqlToQuery(
      childLifecycleEvidenceCandidatesSql(sql`root.workspace_id`, sql`root.id`),
    );
    expect(query.sql).toContain("candidates as materialized");
    expect(query.sql.indexOf("limit 32")).toBeLessThan(query.sql.indexOf("octet_length"));
    expect(query.sql.slice(0, query.sql.indexOf("limit 32"))).not.toContain("truncation");
  });
  test("answers, failure and human action are meaningful; housekeeping is not", () => {
    for (const type of [
      "agent.message.completed",
      "turn.completed",
      "turn.failed",
      "session.requiresAction",
      "session.humanInput.requested",
      "tool.auth_needed",
    ]) {
      expect(MEANINGFUL_SESSION_EVENT_TYPES as readonly string[]).toContain(type);
    }
    for (const type of [
      "sandbox.box.terminated",
      "workspace.revision.captured",
      "turn.event.rejected_late",
      "agent.message.delta",
      "session.status.changed",
      "agent.toolCall.output",
    ]) {
      expect(MEANINGFUL_SESSION_EVENT_TYPES as readonly string[]).not.toContain(type);
    }
  });
  test("the meaningful predicate excludes stale, duplicate and maintenance events", () => {
    const predicate = new PgDialect().sqlToQuery(meaningfulSessionEventSql("meaningful")).sql;
    expect(predicate).toContain("duplicate_of_event_id is null");
    expect(predicate).toContain("turn_association = 'current'");
    expect(predicate).toContain("maintenance");
    expect(predicate).toContain("segmentLimit");
  });
});
