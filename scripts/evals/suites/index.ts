/** Every suite the `eval` command can run, by id. Add a suite here. */
import type { Suite } from "../core/types";
import { prReviewerSuite } from "./pr-reviewer/suite";

export const SUITES: Record<string, Suite> = {
  [prReviewerSuite.id]: prReviewerSuite as Suite,
};
