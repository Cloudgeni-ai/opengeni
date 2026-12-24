import type { ResolvedComputerSession, ResolvedComputerTarget } from "../computer-current-window";
import type { InteractionToolContext } from "./context";
import { goneComputerPart, isGoneBrowserError } from "./gone-targets";
import { explainMissingSession } from "./missing-sessions";

/** Run one call on the requested or current computer and remember it on
 * success. */
export async function onComputer<T>(
  tools: InteractionToolContext,
  computerSessionId: string | undefined,
  run: (computer: ResolvedComputerSession) => Promise<T>,
): Promise<T> {
  const computer = await tools.currentComputer.session(computerSessionId);
  try {
    const output = await run(computer);
    tools.currentComputer.use(computer.computerSessionId);
    return output;
  } catch (error) {
    if (isGoneBrowserError(error)) tools.currentComputer.failed(computer, goneComputerPart(error));
    throw await explainMissingSession(tools, error, "ComputerSession", computerSessionId);
  }
}

/** Run one call on the requested or current window and remember, on
 * success, the window it leaves the agent in: the one it acted on, or the
 * one the action opened. A read may start in a window the agent has not
 * used yet. */
export async function onComputerWindow<T>(
  tools: InteractionToolContext,
  value: { computerSessionId?: string | undefined; targetId?: string | undefined },
  run: (window: ResolvedComputerTarget) => Promise<T>,
  leftIn: (output: T) => string | null | undefined = () => null,
  reading = false,
): Promise<T> {
  const window = await tools.currentComputer.target(value, reading);
  try {
    const output = await run(window);
    tools.currentComputer.use(window.computerSessionId, leftIn(output) ?? window.targetId);
    return output;
  } catch (error) {
    if (isGoneBrowserError(error)) tools.currentComputer.failed(window, goneComputerPart(error));
    throw await explainMissingSession(tools, error, "ComputerSession", value.computerSessionId);
  }
}
