import { Loader2Icon } from "lucide-react";
import { useState } from "react";

import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { apiErrorAdvice, apiErrorDetails, isPermissionDenied } from "@opengeni/react/ui/api-error";

const SERVER_ERROR_ADVICE = apiErrorAdvice({ status: 500 });

/**
 * A billing read that failed: a calm line without Try again when the viewer
 * lacks the permission, otherwise what happened and what to do. A caller that
 * keeps this on screen while it reads again passes `retrying`, so the button
 * answers at once and a second failure says so.
 */
export function BillingLoadFailure(props: {
  /** What didn't load, for "Couldn't load …". */
  what: string;
  denied: string;
  error: Error;
  retrying?: boolean | undefined;
  onRetry: () => void;
}) {
  const [tried, setTried] = useState(false);
  // A background read nobody asked for here doesn't count as a retry.
  const retrying = tried && (props.retrying ?? false);
  if (isPermissionDenied(props.error)) {
    return <p className="text-xs leading-[18px] text-fg-muted">{props.denied}</p>;
  }
  // A server error's advice is only "try again", which the button already says.
  const advice = apiErrorAdvice(props.error);
  const load = tried && !retrying ? "Still couldn't load" : "Couldn't load";
  return (
    <ErrorMessage
      variant="inline"
      title={`${load} ${props.what}.`}
      announce
      action={
        <RowButton
          // aria-disabled, not disabled, so keyboard focus stays on it.
          aria-disabled={retrying || undefined}
          onClick={() => {
            if (retrying) return;
            setTried(true);
            props.onRetry();
          }}
        >
          {retrying ? (
            <Loader2Icon aria-hidden="true" className="motion-safe:animate-spin" />
          ) : null}
          <span>{retrying ? "Trying again…" : "Try again"}</span>
        </RowButton>
      }
      {...apiErrorDetails(props.error)}
    >
      {advice === SERVER_ERROR_ADVICE ? null : advice}
    </ErrorMessage>
  );
}
