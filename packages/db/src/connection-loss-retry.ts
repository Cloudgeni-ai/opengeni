import {
  isDatabaseConnectionLoss,
  isRetryableDatabaseTransportFailure,
} from "./persistence-errors";

const RETRY_BUDGET_MS = 15_000;
const RETRY_MAX_DELAY_MS = 4_000;

/**
 * Repeats one database step when its connection drops, for work that nothing
 * else would redo. Only for steps that change nothing more when they repeat:
 * the lost reply may have been to a commit.
 */
export async function retryDatabaseConnectionLoss<T>(step: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + RETRY_BUDGET_MS;
  for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, RETRY_MAX_DELAY_MS)) {
    try {
      return await step();
    } catch (error) {
      const connectionLost =
        isDatabaseConnectionLoss(error) || isRetryableDatabaseTransportFailure(error);
      if (!connectionLost || Date.now() + delayMs > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
