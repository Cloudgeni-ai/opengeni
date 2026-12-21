/**
 * Binary-unit byte counts for operator reports. A module of its own: the API
 * image bundles each operator command as a separate entry, and an entry that
 * imported another would lose its `import.meta.main` guard to a shared chunk.
 */
export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}
