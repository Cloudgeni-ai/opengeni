export async function withTimeout<T>(
  work: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function withDeadline<T>(
  work: Promise<T>,
  deadlineAt: number,
  message: string,
): Promise<T> {
  if (!Number.isFinite(deadlineAt)) throw new Error("deadlineAt must be finite");
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    void work.catch(() => undefined);
    throw new Error(message);
  }
  return await withTimeout(work, remainingMs, message);
}
