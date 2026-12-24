import { toast } from "sonner";
import { apiErrorAdvice } from "@opengeni/react/ui/api-error";

/** A failed action: what happened as the title, what to do under it. */
export function actionFailed(what: string, error: unknown) {
  toast.error(what, { description: apiErrorAdvice(error) });
}
