import type { Settings } from "./settings/schema";

/** Distinct inputs whose result a process keeps, per derived table. */
const RECENT_RESULTS = 16;

type DerivedResult<T> = {
  /** What the derivation read outside the settings, as `revision` named it. */
  revision: unknown;
  /** Every setting the derivation read, with the value it saw. */
  reads: Map<PropertyKey, unknown>;
  value: Readonly<T>;
};

/**
 * A table derived from settings alone, built again only when a setting it is
 * built from differs. A model call asks for the model catalog and its price
 * tables many times, and building one walks and validates every configured
 * provider and model.
 *
 * The derivation runs on a recording view of the settings, so what it depends
 * on is observed, not declared: a changed setting is always seen, also one
 * changed in place, and a new settings object with the same relevant values
 * (another turn, a provider overlay) reuses the result. Settings that are
 * themselves objects are compared by identity.
 *
 * Every caller gets the same frozen result. One that hands out something its
 * own caller may change makes a copy. A derivation that throws is not kept.
 *
 * `revision` stands for everything else the derivation reads: its result
 * changes whenever that does. A derivation that looks at which settings exist
 * instead of reading them by name works, but its result is not kept.
 */
export function derivedFromSettings<T extends object>(
  derive: (settings: Settings) => T,
  revision: () => unknown = () => undefined,
): (settings: Settings) => Readonly<T> {
  const recent: DerivedResult<T>[] = [];
  return (settings) => {
    const known = recent.findIndex(
      (result) => result.revision === revision() && readsAreUnchanged(result.reads, settings),
    );
    if (known >= 0) {
      const [result] = recent.splice(known, 1);
      recent.unshift(result!);
      return result!.value;
    }
    const recording = recordReads(settings);
    const value = deepFreeze(derive(recording.settings));
    if (recording.complete()) {
      // Taken after deriving: a derivation may itself record what it found.
      recent.unshift({ revision: revision(), reads: recording.reads, value });
      if (recent.length > RECENT_RESULTS) recent.pop();
    }
    return value;
  };
}

function readsAreUnchanged(reads: ReadonlyMap<PropertyKey, unknown>, settings: Settings): boolean {
  for (const [property, seen] of reads) {
    if (!Object.is(Reflect.get(settings, property), seen)) return false;
  }
  return true;
}

/** A view of the settings that notes each value read through it. */
function recordReads(settings: Settings): {
  settings: Settings;
  reads: Map<PropertyKey, unknown>;
  /** False once something other than a named setting was read, such as the list of names. */
  complete: () => boolean;
} {
  const reads = new Map<PropertyKey, unknown>();
  let complete = true;
  return {
    reads,
    complete: () => complete,
    settings: new Proxy(settings, {
      get(target, property) {
        if (reads.has(property)) return reads.get(property);
        const value: unknown = Reflect.get(target, property);
        reads.set(property, value);
        return value;
      },
      has(target, property) {
        complete = false;
        return Reflect.has(target, property);
      },
      ownKeys(target) {
        complete = false;
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor(target, property) {
        complete = false;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    }),
  };
}

function deepFreeze<T extends object>(value: T): T {
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === "object") deepFreeze(child);
  }
  return value;
}
