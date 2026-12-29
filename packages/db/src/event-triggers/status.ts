import type { EventStatusReasonCode } from "@opengeni/contracts";

/**
 * Why a source or trigger is not active: the English sentence people and
 * agents read, a code (`EVENT_STATUS_REASON_CODES`) clients word in their own
 * language, and what the app or server said, when it said something.
 */
export type EventStatusReason = {
  text: string;
  code: EventStatusReasonCode;
  detail?: string | null;
};

const STATUS_REASON_MAX_CHARS = 500;

export function storedStatusReason(status: string, reason: EventStatusReason | null | undefined) {
  if (status === "active" || !reason) {
    return {
      statusReason: status === "active" ? null : "Blocked",
      statusReasonCode: null,
      statusReasonDetail: null,
    };
  }
  const detail = reason.detail?.trim().slice(0, STATUS_REASON_MAX_CHARS) || null;
  return {
    statusReason: reason.text.trim().slice(0, STATUS_REASON_MAX_CHARS) || "Blocked",
    statusReasonCode: reason.code,
    statusReasonDetail: detail,
  };
}

/** The stored reason as clients read it: none while active. */
export function statusReasonFields(row: {
  status: string;
  statusReason: string | null;
  statusReasonCode: string | null;
  statusReasonDetail: string | null;
}) {
  const active = row.status === "active";
  return {
    statusReason: active ? null : row.statusReason,
    statusReasonCode: active ? null : row.statusReasonCode,
    statusReasonDetail: active || !row.statusReasonCode ? null : row.statusReasonDetail,
  };
}

/** The Temporal workflow id, and so the run producer key, of an occurrence's run. */
export function eventOccurrenceProducerKey(occurrenceId: string): string {
  return `scheduled-task-event:${occurrenceId}`;
}
