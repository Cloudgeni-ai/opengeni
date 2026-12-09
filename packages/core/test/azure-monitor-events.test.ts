import { describe, expect, test } from "bun:test";
import {
  SCHEDULED_OCCURRENCE_EVENT_DATA_MAX_BYTES,
  WEBHOOK_FORMAT_PRESETS,
  WebhookFormat,
  type EventCondition,
  eventTypeName,
  webhookFormatOfPreset,
} from "@opengeni/contracts";
import {
  boundEvent,
  boundEventData,
  eventMatchesTrigger,
  jsonUtf8Bytes,
  readPath,
  webhookAdapterFor,
  webhookEventTypeCatalog,
  WebhookBodyError,
  type MatchableEvent,
} from "../src/domain/event-triggers";
// Microsoft's documented common alert schema payloads, copied as published:
// `metricResolved` is "Sample alert payload" from
// https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-common-schema
// and the others are the "Sample test action" payloads (metric with a static
// threshold, log alert V1 by number of results, log alert V2, activity log,
// service health) from
// https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-payload-samples
import samples from "./fixtures/azure-monitor-common-alert-schema.json";

const encoder = new TextEncoder();
const receivedAt = new Date("2026-12-03T10:00:00.000Z");
const secret = "u3T9kq2LxP0wZ7vN4bC8yR1d";

type Alert = { schemaId: string; data: { essentials: Record<string, unknown> } };

describe("Azure Monitor's format: the common alert schema with a secret in the address", () => {
  const adapter = webhookAdapterFor({
    adapter: "custom",
    format: webhookFormatOfPreset("azure-monitor"),
  });
  const bodyOf = (alert: unknown) => encoder.encode(JSON.stringify(alert));
  const read = (alert: unknown) => {
    const reading = adapter.read({ headers: new Headers(), body: bodyOf(alert), receivedAt });
    if (reading.kind !== "events") throw new Error("expected events");
    expect(reading.events).toHaveLength(1);
    return reading.events[0]!;
  };
  /** The same alert as Azure sends it when it fires: no resolved time yet. */
  const fired = (alert: Alert): Alert => {
    const { resolvedDateTime: _resolved, ...essentials } = alert.data.essentials;
    return {
      ...alert,
      data: { ...alert.data, essentials: { ...essentials, monitorCondition: "Fired" } },
    };
  };

  test("the preset is a url_token format that parses with its defaults", () => {
    expect(webhookFormatOfPreset("azure-monitor")).toMatchObject({
      preset: "azure-monitor",
      signature: { scheme: "url_token", parameter: "token" },
      eventId: { separator: "." },
    });
    // The preset's name fits what a stored format's `preset` may hold, so an
    // API or worker from before the preset reads the source unchanged.
    expect(WebhookFormat.safeParse(WEBHOOK_FORMAT_PRESETS["azure-monitor"]).success).toBe(true);
  });

  test("only the address's own secret verifies; no header is read", () => {
    const verify = (query: string) =>
      adapter.verify({
        secret,
        headers: new Headers({ authorization: `Bearer ${secret}` }),
        body: bodyOf(samples.metricFired),
        query: new URLSearchParams(query),
      });
    expect(verify(`token=${secret}`)).toEqual({ ok: true, deliveryKey: null });
    expect(verify(`token=${secret}x`)).toEqual({
      ok: false,
      reason: "The address's ?token= is not the secret",
    });
    expect(verify(`token=${secret.slice(0, -1)}`).ok).toBe(false);
    expect(verify("token=")).toEqual({
      ok: false,
      reason: "The address's ?token= is not the secret",
    });
    expect(verify("")).toEqual({ ok: false, reason: "The address has no ?token= secret" });
    expect(verify(`key=${secret}`)).toEqual({
      ok: false,
      reason: "The address has no ?token= secret",
    });
    expect(adapter.retainedHeaders).toEqual([]);
  });

  test("a fired metric alert reads as Fired, about its rule, at the time it fired", () => {
    const event = read(samples.metricFired);
    const essentials = samples.metricFired.data.essentials;
    expect(event).toMatchObject({
      type: "Fired",
      externalId: `${essentials.alertId}.Fired.${essentials.firedDateTime}`,
      occurredAt: new Date("2025-04-15T18:17:12.851Z"),
      subject: "test-metricAlertRule",
      summary: essentials.description,
      url: null,
      actor: { kind: "unknown", name: null },
    });
    // The whole alert is the event's data: essentials, context and custom properties.
    expect(readPath(event.data, "data.essentials.severity")).toBe("Sev4");
    expect(readPath(event.data, "data.essentials.alertTargetIDs")).toEqual(
      essentials.alertTargetIDs,
    );
    expect(readPath(event.data, "data.alertContext.conditionType")).toBe(
      "SingleResourceMultipleMetricCriteria",
    );
    expect(readPath(event.data, "data.customProperties")).toEqual(
      samples.metricFired.data.customProperties,
    );
    expect(
      eventTypeName(event.type, { kind: "webhook", adapter: "custom", preset: "azure-monitor" }),
    ).toBe("Alert fired");
  });

  test("a resolved alert reads as Resolved at the time it resolved, named by its rule without a description", () => {
    const event = read(samples.metricResolved);
    const essentials = samples.metricResolved.data.essentials;
    expect(essentials.description).toBe("");
    expect(event).toMatchObject({
      type: "Resolved",
      externalId: `${essentials.alertId}.Resolved.${essentials.firedDateTime}`,
      occurredAt: new Date("2019-03-22T14:03:16.224Z"),
      subject: "WCUS-R2-Gen2",
      summary: "WCUS-R2-Gen2",
      url: null,
    });
    expect(
      eventTypeName(event.type, { kind: "webhook", adapter: "custom", preset: "azure-monitor" }),
    ).toBe("Alert resolved");
  });

  test("the event id is stable per alert and state: a resend is the same event, its resolution and a later test alert are not", () => {
    const resolved = read(samples.metricResolved);
    const firing = read(fired(samples.metricResolved));
    expect(firing.type).toBe("Fired");
    expect(firing.occurredAt).toEqual(new Date("2019-03-22T13:58:24.371Z"));
    // Azure retries a webhook that failed; the notification again has the same id.
    expect(read(fired(samples.metricResolved)).externalId).toBe(firing.externalId);
    expect(read(JSON.parse(JSON.stringify(samples.metricResolved))).externalId).toBe(
      resolved.externalId,
    );
    // The same alert id, fired then resolved: two events.
    expect(resolved.externalId).not.toBe(firing.externalId);
    expect(
      firing.externalId?.startsWith(`${samples.metricResolved.data.essentials.alertId}.`),
    ).toBe(true);
    // An action group's test alerts share one mock alert id; the time each
    // fired keeps them apart.
    const metricTest = read(samples.metricFired);
    const logTest = read(samples.logV2Fired);
    expect(samples.metricFired.data.essentials.alertId).toBe(
      samples.logV2Fired.data.essentials.alertId,
    );
    expect(metricTest.externalId).not.toBe(logTest.externalId);
    // Every id fits what an event stores, whole.
    for (const event of [resolved, firing, metricTest, logTest]) {
      expect(boundEvent(event, receivedAt).externalId).toBe(event.externalId);
      expect(event.externalId!.length).toBeLessThan(200);
    }
    // An alert without an id has none, so it is never taken for another alert.
    const { alertId: _alertId, ...withoutId } = samples.metricFired.data.essentials;
    expect(
      read({ ...samples.metricFired, data: { ...samples.metricFired.data, essentials: withoutId } })
        .externalId,
    ).toBeNull();
  });

  test("a long rule path as the alert id still tells firings apart, and a resend is still the same event", () => {
    // An activity log test alert's id is its rule's resource ID; a long
    // resource group and rule name make it longer than an id is kept whole.
    const alertId =
      "/subscriptions/aaaa0a0a-bb1b-cc2c-dd3d-eeeeee4e4e4e/resourceGroups/rg-platform-monitoring-prod-westeurope/providers/microsoft.insights/activityLogAlerts/Service Health - Azure OpenAI and AKS incidents in West Europe";
    expect(alertId.length).toBeGreaterThan(200);
    const firing = (firedDateTime: string) => ({
      ...samples.activityLogFired,
      data: {
        ...samples.activityLogFired.data,
        essentials: { ...samples.activityLogFired.data.essentials, alertId, firedDateTime },
      },
    });
    const monday = read(firing("2026-11-30T08:15:02.1234567Z"));
    const tuesday = read(firing("2026-12-01T08:15:02.1234567Z"));
    const resent = read(JSON.parse(JSON.stringify(firing("2026-11-30T08:15:02.1234567Z"))));
    expect(monday.externalId).not.toBe(tuesday.externalId);
    expect(resent.externalId).toBe(monday.externalId);
    expect(monday.externalId).toStartWith(alertId.slice(0, 120));
    expect(monday.externalId).toMatch(/#sha256:[0-9a-f]{64}$/u);
    // The id is stored whole, so the unique index tells the two firings apart.
    for (const event of [monday, tuesday]) {
      expect(boundEvent(event, receivedAt).externalId).toBe(event.externalId);
      expect(encoder.encode(event.externalId!).byteLength).toBeLessThanOrEqual(200);
    }
    // An id in characters of several bytes each is still stored whole.
    const wide = read(firing(`2026-11-30T08:15:02.1234567Z${"Ø".repeat(150)}`));
    expect(boundEvent(wide, receivedAt).externalId).toBe(wide.externalId);
    // A custom format that isn't this preset cuts a long id at 200 characters,
    // as before, so the ids it stored still match a resend.
    const custom = webhookAdapterFor({
      adapter: "custom",
      format: WebhookFormat.parse({
        signature: { scheme: "url_token" },
        type: { path: "data.essentials.monitorCondition" },
        eventId: "data.essentials.alertId",
      }),
    }).read({
      headers: new Headers(),
      body: bodyOf(firing("2026-11-30T08:15:02.1234567Z")),
      receivedAt,
    });
    if (custom.kind !== "events") throw new Error("expected events");
    expect(custom.events[0]!.externalId).toBe(alertId.slice(0, 200));
  });

  test("a resolved alert without a resolved time reads at the time it fired", () => {
    // Azure sends a resolved time only for metric alerts.
    const essentials = samples.logV1Fired.data.essentials;
    const resolved = read({
      ...samples.logV1Fired,
      data: {
        ...samples.logV1Fired.data,
        essentials: { ...essentials, monitorCondition: "Resolved" },
      },
    });
    expect(resolved.type).toBe("Resolved");
    expect(resolved.occurredAt).toEqual(new Date(essentials.firedDateTime as string));
  });

  test("log and activity log alerts read the same way; the link is the one the schema gives at a fixed place", () => {
    const logV1 = read(samples.logV1Fired);
    expect(logV1).toMatchObject({
      type: "Fired",
      subject: "test-logAlertRule-v1-numResults",
      summary: "Alert rule description",
      url: samples.logV1Fired.data.alertContext.LinkToFilteredSearchResultsUI,
    });
    expect(boundEvent(logV1, receivedAt).url).toStartWith("https://portal.azure.com");
    // A log alert V2 holds its links per condition, in a list no path reads;
    // they stay in the event's data.
    const logV2 = read(samples.logV2Fired);
    expect(logV2).toMatchObject({ type: "Fired", subject: "test-logAlertRule-v2", url: null });
    expect(JSON.stringify(logV2.data)).toContain("linkToFilteredSearchResultsUI");
    // "Activity Log" has a space; the type is the monitor condition, never the signal.
    const activity = read(samples.activityLogFired);
    expect(activity).toMatchObject({
      type: "Fired",
      subject: "test-activityLogAlertRule",
      occurredAt: new Date("2025-04-15T11:26:21.386Z"),
      url: null,
    });
    expect(readPath(activity.data, "data.essentials.signalType")).toBe("Activity Log");
    // The investigation link, where Azure sends one, comes first.
    const investigationLink = "https://portal.azure.com/#view/Microsoft_Azure_Monitoring_Alerts/x";
    expect(
      read({
        ...samples.logV1Fired,
        data: {
          ...samples.logV1Fired.data,
          essentials: { ...samples.logV1Fired.data.essentials, investigationLink },
        },
      }).url,
    ).toBe(investigationLink);
  });

  test("a Service Health alert spells its signal ActivityLog, so the catalog names both spellings and in matches them", () => {
    const health = boundEvent(read(samples.serviceHealthFired), receivedAt);
    expect(health).toMatchObject({ type: "Fired", subject: "test-ServiceHealthAlertRule" });
    expect(readPath(health.data, "data.essentials.signalType")).toBe("ActivityLog");
    const activity = boundEvent(read(samples.activityLogFired), receivedAt);
    expect(readPath(activity.data, "data.essentials.signalType")).toBe("Activity Log");
    const signalType = webhookEventTypeCatalog(
      { adapter: "custom", format: { preset: "azure-monitor" } },
      [],
    )[0]!.fields.find((entry) => entry.field === "data.data.essentials.signalType");
    expect(signalType?.description).toContain("Activity Log,");
    expect(signalType?.description).toContain("ActivityLog");
    const trigger = (condition: EventCondition) => ({
      eventTypes: ["Fired"],
      conditions: [condition],
      includeOwnEvents: false,
    });
    const field = "data.data.essentials.signalType";
    // equals on one spelling misses the other kind of activity log alert.
    const spaced = trigger({ field, op: "equals", value: "Activity Log" });
    expect(eventMatchesTrigger({ ...activity }, spaced)).toBe(true);
    expect(eventMatchesTrigger({ ...health }, spaced)).toBe(false);
    const both = trigger({ field, op: "in", value: ["Activity Log", "ActivityLog"] });
    expect(eventMatchesTrigger({ ...activity }, both)).toBe(true);
    expect(eventMatchesTrigger({ ...health }, both)).toBe(true);
  });

  test("a body that is not a common alert schema alert is refused, saying what is missing", () => {
    const refused = (body: Uint8Array) => {
      try {
        adapter.read({ headers: new Headers(), body, receivedAt });
      } catch (error) {
        if (error instanceof WebhookBodyError) return error.message;
        throw error;
      }
      throw new Error("expected the body to be refused");
    };
    expect(refused(encoder.encode("not json"))).toBe("The body is not JSON");
    expect(refused(encoder.encode('{"schemaId": "azureMonitorCommonAlertSchema", "data": {'))).toBe(
      "The body is not JSON",
    );
    expect(refused(bodyOf([samples.metricFired]))).toBe("The body is not a JSON object");
    expect(refused(bodyOf("Fired"))).toBe("The body is not a JSON object");
    const noType = 'An event has no "data.essentials.monitorCondition" for its type';
    expect(refused(bodyOf({}))).toBe(noType);
    expect(refused(bodyOf({ schemaId: "azureMonitorCommonAlertSchema", data: {} }))).toBe(noType);
    // An action without the common alert schema turned on sends the alert
    // type's own older shape, which has no essentials.
    expect(
      refused(
        bodyOf({
          schemaId: "AzureMonitorMetricAlert",
          data: { version: "2.0", status: "Activated", context: { name: "cpu-high" } },
        }),
      ),
    ).toBe(noType);
    const essentials = samples.metricFired.data.essentials;
    for (const monitorCondition of [null, "", "Fired again", ["Fired"], { state: "Fired" }]) {
      expect(() =>
        adapter.read({
          headers: new Headers(),
          body: bodyOf({
            ...samples.metricFired,
            data: { essentials: { ...essentials, monitorCondition } },
          }),
          receivedAt,
        }),
      ).toThrow(WebhookBodyError);
    }
    // Times Azure didn't send, or that aren't times, fall back to when it arrived.
    expect(
      read({
        ...samples.metricFired,
        data: { essentials: { ...essentials, firedDateTime: "soon" } },
      }).occurredAt,
    ).toEqual(receivedAt);
  });

  test("the preset lists Fired and Resolved with the fields conditions can match", () => {
    const catalog = webhookEventTypeCatalog(
      { adapter: "custom", format: { preset: "azure-monitor" } },
      [
        { type: "Fired", count: 3 },
        { type: "Acknowledged", count: 1 },
      ],
    );
    expect(catalog.map((entry) => entry.type)).toEqual(["Fired", "Resolved", "Acknowledged"]);
    const fields = catalog[0]!.fields.map((entry) => entry.field);
    expect(fields).toContain("data.data.essentials.severity");
    expect(fields).toContain("data.data.essentials.alertTargetIDs");
    // Every listed field is in Microsoft's samples, where a condition reads it.
    const stored = boundEvent(read(samples.metricFired), receivedAt);
    const matchable: MatchableEvent = { ...stored };
    for (const field of fields) {
      expect({ field, value: readPath(matchable.data, field.slice("data.".length)) }).toEqual({
        field,
        value: expect.anything(),
      });
    }
    const trigger = (conditions: EventCondition[]) => ({
      eventTypes: ["Fired"],
      conditions,
      includeOwnEvents: false,
    });
    expect(
      eventMatchesTrigger(
        matchable,
        trigger([
          { field: "data.data.essentials.severity", op: "in", value: ["Sev3", "Sev4"] },
          {
            field: "data.data.essentials.alertTargetIDs",
            op: "contains",
            value: samples.metricFired.data.essentials.alertTargetIDs[0]!,
          },
          {
            field: "data.data.essentials.configurationItems",
            op: "contains",
            value: "test-storageAccount",
          },
        ]),
      ),
    ).toBe(true);
    expect(
      eventMatchesTrigger(
        matchable,
        trigger([{ field: "data.data.essentials.severity", op: "in", value: ["Sev0", "Sev1"] }]),
      ),
    ).toBe(false);
    // A trigger on Fired does not run when the alert resolves.
    expect(
      eventMatchesTrigger({ ...boundEvent(read(samples.metricResolved), receivedAt) }, trigger([])),
    ).toBe(false);
  });

  test("a run's excerpt keeps a metric, activity log or log V2 alert's essentials whole and says when it cut", () => {
    for (const name of [
      "metricFired",
      "metricResolved",
      "activityLogFired",
      "logV2Fired",
    ] as const) {
      const alert = samples[name];
      const stored = boundEvent(read(alert), receivedAt);
      // The stored event is the whole alert.
      expect(stored.dataTruncated).toBe(false);
      expect(stored.data).toEqual(alert);
      const excerpt = boundEventData(stored.data, SCHEDULED_OCCURRENCE_EVENT_DATA_MAX_BYTES);
      expect(jsonUtf8Bytes(excerpt.data)).toBeLessThanOrEqual(
        SCHEDULED_OCCURRENCE_EVENT_DATA_MAX_BYTES,
      );
      expect({ name, essentials: readPath(excerpt.data, "data.essentials") }).toEqual({
        name,
        essentials: alert.data.essentials,
      });
    }
    // Both log alert samples are larger than a run's excerpt. The run says its
    // data was cut, so the agent reads the stored event for the rest.
    for (const name of ["logV1Fired", "logV2Fired"] as const) {
      const stored = boundEvent(read(samples[name]), receivedAt);
      expect(stored.dataTruncated).toBe(false);
      expect(boundEventData(stored.data, SCHEDULED_OCCURRENCE_EVENT_DATA_MAX_BYTES).truncated).toBe(
        true,
      );
    }
  });
});
