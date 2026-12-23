import { getLogger } from "@openai/agents-core";

export const logger: ReturnType<typeof getLogger> = getLogger("opengeni:agent-loop");
