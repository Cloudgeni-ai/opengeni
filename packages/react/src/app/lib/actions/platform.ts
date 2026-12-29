/** Whose keyboard notation and modifiers apply. Apart from the chords, since the app's first load reads it. */
export type ChordPlatform = "mac" | "other";

export function currentPlatform(): ChordPlatform {
  if (typeof navigator === "undefined") return "other";
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const platform = uaData?.platform ?? navigator.platform ?? "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "mac" : "other";
}
