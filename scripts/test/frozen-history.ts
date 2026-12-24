import { plugin } from "bun";

/**
 * A run's conversation only grows: what a request sent and a save stored must
 * never change afterwards. Under this preload every item of the conversation is
 * frozen, nested values too, as soon as a response joins it, so code that
 * changes one fails at that line. The product does not freeze anything.
 */
plugin({
  name: "frozen run history",
  setup(build) {
    build.onLoad(
      { filter: /\/packages\/runtime\/src\/agent-loop\/run-state\.ts$/u },
      async ({ path }) => ({
        loader: "ts",
        contents: `${await Bun.file(path).text()}
import { freezeHistory } from ${JSON.stringify(import.meta.path)};
freezeHistory(RunState);
`,
      }),
    );
  },
});

type RunStateClass = {
  prototype: { readonly history: readonly unknown[]; addResponse(items: never): void };
};

export function freezeHistory(runState: RunStateClass): void {
  const addResponse = runState.prototype.addResponse;
  runState.prototype.addResponse = function (items) {
    addResponse.call(this, items);
    for (const item of this.history) freeze(item);
  };
}

function freeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  // Bytes can't be frozen.
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
  Object.freeze(value);
  for (const property of Object.values(Object.getOwnPropertyDescriptors(value))) {
    freeze(property.value);
  }
}
