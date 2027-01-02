import { ModelMark } from "../../components/model-mark";
import { billingClassForMissingSelection } from "../../model-picker-model";
import { BillingClassMark, type BillingClass } from "./billing-class-mark";

/**
 * The mark for the model a chat runs on, as in its header and message box: the
 * subscription's when one pays for it (GPT through Cursor shows Cursor), else
 * the model maker's.
 */
export function ModelPlanMark({
  modelId,
  billingClass = billingClassForMissingSelection(modelId),
  logoUrl,
  className,
}: {
  modelId: string;
  /** From the model list; otherwise read from the model's id. */
  billingClass?: BillingClass | undefined;
  logoUrl?: string | undefined;
  className?: string | undefined;
}) {
  // The model's name stands beside it, so screen readers skip the mark.
  const plan = <BillingClassMark billingClass={billingClass} className={className} aria-label="" />;
  return billingClass.endsWith("_subscription") ? (
    plan
  ) : (
    <ModelMark model={{ id: modelId, logoUrl }} className={className} fallback={plan} />
  );
}
