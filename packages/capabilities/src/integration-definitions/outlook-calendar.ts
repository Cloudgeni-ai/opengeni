import { accountIdentityFacet } from "./facets";
import {
  MICROSOFT_GRAPH_BASE_URL,
  MICROSOFT_GRAPH_OPENAPI_PIN,
  MICROSOFT_GRAPH_OPENAPI_URL,
  RECIPIENTS_EXAMPLE,
  RESPONSE_BODY,
  microsoftOAuth,
} from "./microsoft-graph";
import type { IntegrationDefinition } from "./types";

const CALENDAR_SCOPE = ["Calendars.ReadWrite"] as const;

const EVENT_TIME_EXAMPLE =
  '"start":{"dateTime":"2026-11-16T09:00:00","timeZone":"Europe/Oslo"},"end":{"dateTime":"2026-11-16T09:30:00","timeZone":"Europe/Oslo"}';

export const MICROSOFT_OUTLOOK_CALENDAR_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "microsoft-outlook-calendar",
  name: "Outlook Calendar",
  summary: "Calendars, events, availability, and scheduling.",
  protocol: "openapi",
  provider: { id: "microsoft", domain: "graph.microsoft.com" },
  source: {
    kind: "openapi",
    url: MICROSOFT_GRAPH_OPENAPI_URL,
    pinned: MICROSOFT_GRAPH_OPENAPI_PIN,
    schemaMode: "provider_validated_json",
    operationAllowlist: [
      {
        path: "/me/calendars",
        method: "get",
        summary: "List calendars",
        requiredScopes: CALENDAR_SCOPE,
        description: "List the signed-in person's calendars with their ids.",
      },
      {
        path: "/me/calendar",
        method: "get",
        summary: "Get default calendar",
        requiredScopes: CALENDAR_SCOPE,
        description: "Read the signed-in person's default calendar.",
      },
      {
        path: "/me/calendarView",
        method: "get",
        summary: "List events in a time range",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "List the signed-in person's events between startDateTime and endDateTime (ISO 8601, for example 2026-11-16T00:00:00Z), including each occurrence of recurring events. Order with $orderby=start/dateTime, pick fields with $select, and page with $top and @odata.nextLink.",
      },
      {
        path: "/me/calendars/{calendar-id}/calendarView",
        method: "get",
        summary: "List events in a time range in a calendar",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "List one calendar's events between startDateTime and endDateTime (ISO 8601), including each occurrence of recurring events.",
      },
      {
        path: "/me/events",
        method: "get",
        summary: "List events",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "List events in the default calendar as single events and recurring series, not each occurrence; use the time range tool for a schedule. Filter with $filter, pick fields with $select, and page with $top and $skip.",
      },
      {
        path: "/me/events",
        method: "post",
        summary: "Create event",
        requiredScopes: CALENDAR_SCOPE,
        description: `Create an event in the default calendar. Send {"subject":"...",${EVENT_TIME_EXAMPLE},"attendees":[{"emailAddress":{"address":"..."},"type":"required"}]}. Attendees get an invitation.`,
      },
      {
        path: "/me/calendars/{calendar-id}/events",
        method: "get",
        summary: "List events in a calendar",
        requiredScopes: CALENDAR_SCOPE,
        description: "List events in one calendar as single events and recurring series.",
      },
      {
        path: "/me/calendars/{calendar-id}/events",
        method: "post",
        summary: "Create event in a calendar",
        requiredScopes: CALENDAR_SCOPE,
        description: `Create an event in one calendar. Send {"subject":"...",${EVENT_TIME_EXAMPLE}}. Attendees get an invitation.`,
      },
      {
        path: "/me/events/{event-id}",
        method: "get",
        summary: "Get event",
        requiredScopes: CALENDAR_SCOPE,
        description: "Read one event by its id.",
      },
      {
        path: "/me/events/{event-id}",
        method: "patch",
        summary: "Update event",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "Update an event; send only the fields to change, such as subject, start, end, location or attendees. Attendees get an update for a meeting the signed-in person organizes.",
      },
      {
        path: "/me/events/{event-id}",
        method: "delete",
        summary: "Delete event",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "Delete an event from the calendar. To call off a meeting the signed-in person organizes and tell attendees, cancel it instead.",
      },
      {
        path: "/me/events/{event-id}/accept",
        method: "post",
        summary: "Accept invitation",
        requiredScopes: CALENDAR_SCOPE,
        description: `Accept a meeting invitation. ${RESPONSE_BODY}`,
      },
      {
        path: "/me/events/{event-id}/tentativelyAccept",
        method: "post",
        summary: "Tentatively accept invitation",
        requiredScopes: CALENDAR_SCOPE,
        description: `Tentatively accept a meeting invitation. ${RESPONSE_BODY}`,
      },
      {
        path: "/me/events/{event-id}/decline",
        method: "post",
        summary: "Decline invitation",
        requiredScopes: CALENDAR_SCOPE,
        description: `Decline a meeting invitation. ${RESPONSE_BODY}`,
      },
      {
        path: "/me/events/{event-id}/cancel",
        method: "post",
        summary: "Cancel meeting",
        requiredScopes: CALENDAR_SCOPE,
        description:
          'Cancel a meeting the signed-in person organizes and notify its attendees. Send {"comment":"..."}.',
      },
      {
        path: "/me/events/{event-id}/forward",
        method: "post",
        summary: "Forward invitation",
        requiredScopes: CALENDAR_SCOPE,
        description: `Forward a meeting invitation. Send {${RECIPIENTS_EXAMPLE},"comment":"..."}.`,
      },
      {
        path: "/me/events/{event-id}/instances",
        method: "get",
        summary: "List occurrences",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "List the occurrences of a recurring event between startDateTime and endDateTime (ISO 8601).",
      },
      {
        path: "/me/events/{event-id}/attachments",
        method: "get",
        summary: "List event attachments",
        requiredScopes: CALENDAR_SCOPE,
        description:
          "List an event's attachments. File attachments include their content as base64 contentBytes; use $select=id,name,contentType,size to list them without content.",
      },
      {
        path: "/me/events/{event-id}/attachments/{attachment-id}",
        method: "get",
        summary: "Get event attachment",
        requiredScopes: CALENDAR_SCOPE,
        description: "Read one attachment of an event.",
      },
      {
        path: "/me/calendar/getSchedule",
        method: "post",
        readOnly: true,
        summary: "Get free/busy schedules",
        requiredScopes: CALENDAR_SCOPE,
        description:
          'Read free/busy availability of people, rooms or groups in a time range. Send {"schedules":["..."],"startTime":{"dateTime":"...","timeZone":"UTC"},"endTime":{"dateTime":"...","timeZone":"UTC"},"availabilityViewInterval":30}. Work or school accounts only.',
      },
    ],
    genericPathScope: {
      prefixes: [
        "/me/calendar",
        "/me/calendars",
        "/me/calendarGroups",
        "/me/calendarView",
        "/me/events",
        "/me/reminderView",
      ],
    },
  },
  baseUrl: MICROSOFT_GRAPH_BASE_URL,
  authentication: microsoftOAuth(["Calendars.ReadWrite"]),
  facets: [
    {
      facetKey: "calendar-events",
      kind: "inbound_trigger",
      configSchema: {
        type: "object",
        properties: {
          calendarId: { type: "string", minLength: 1, maxLength: 512 },
          lookaheadDays: { type: "integer", minimum: 1, maximum: 365 },
        },
        additionalProperties: false,
      },
      capabilities: {
        provider: "microsoft-outlook-calendar",
        connectionRequired: true,
        delivery: "poll",
        cursor: "delta_link",
      },
    },
    {
      facetKey: "calendar-delivery",
      kind: "delivery_destination",
      configSchema: {
        type: "object",
        properties: {
          calendarId: { type: "string", minLength: 1, maxLength: 512 },
        },
        additionalProperties: false,
      },
      capabilities: {
        provider: "microsoft-outlook-calendar",
        connectionRequired: true,
        delivery: "calendar_event",
      },
    },
    accountIdentityFacet("microsoft"),
  ],
};
