// The old Computer use URL, kept working. No imports: the route table loads it eagerly.
/**
 * Where an old Computer use link lands on This computer: its `#dictation`
 * anchor opens the Dictation page, anything else the page itself.
 */
export function thisComputerSearchForOldLink(hash: string): { view?: "dictation" } {
  return hash.replace(/^#/, "") === "dictation" ? { view: "dictation" } : {};
}
