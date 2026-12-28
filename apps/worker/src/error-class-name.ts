/** A class name says which step failed without carrying data. */
const ERROR_CLASS_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;

/** The thrown error's class (its own `name`, or its constructor's when it
 * only inherits `Error`), so a failure is diagnosable from the public log even
 * when its cause is not a reviewed public cause name. */
export function errorClassName(error: unknown): string | undefined {
  try {
    if (typeof error !== "object" || error === null) return undefined;
    const own = (error as { name?: unknown }).name;
    const constructorName = (error as { constructor?: { name?: unknown } }).constructor?.name;
    const name =
      typeof own === "string" && own !== "Error"
        ? own
        : typeof constructorName === "string" && constructorName !== "Object"
          ? constructorName
          : own;
    return typeof name === "string" && ERROR_CLASS_NAME.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}
