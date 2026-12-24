import type { ModelResponse } from "@openai/agents";
import type { LazyToolRuntime } from "../src/lazy-tool-transport";
import { transformResponseOutput } from "../src/lazy-tool-transport/dispatch-history";

/** One output item as the turn stores it: what the live transport makes of what the model wrote. */
export async function storedOutputItem(
  item: unknown,
  runtime: LazyToolRuntime,
): Promise<ModelResponse["output"][number]> {
  const output = [item] as ModelResponse["output"];
  return (await transformResponseOutput(output, runtime))[0]!;
}
