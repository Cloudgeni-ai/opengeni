import { TechnicalDetails } from "@opengeni/react/ui/error-message";
import { apiErrorTechnicalFacts } from "@opengeni/react/ui/api-error";
import { userErrorTextWithoutReference } from "@opengeni/react/ui/api-error";

/** What to do next, with an API error's status and reference behind Technical details. */
export function FailureText({ error }: { error: unknown }) {
  const facts = apiErrorTechnicalFacts(error);
  return (
    <>
      {userErrorTextWithoutReference(error)}
      {facts.length > 0 ? (
        <div className="mt-1">
          <TechnicalDetails facts={facts} />
        </div>
      ) : null}
    </>
  );
}
