import { GIT_STATUS_REPO_FRAME } from "./framing";

export const GIT_STATUS_COMMAND = `if [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then printf '${GIT_STATUS_REPO_FRAME}\\0'; git status --porcelain=v2 --branch -z; else printf '${GIT_STATUS_REPO_FRAME}not-repo\\0'; fi`;

// Keep Channel-A's remote hashing aligned with the existing git-credential
// wrapper portability contract: GNU coreutils on managed Linux boxes, stock
// shasum on macOS/BSD Connected Machines, then OpenSSL as the final common
// fallback. Missing or failing implementations remain a typed unavailable read.
export const PORTABLE_SHA256_FILE_FUNCTION = [
  "opengeni_sha256_file() {",
  '  if command -v sha256sum >/dev/null 2>&1 && digest=$(sha256sum -- "$1" 2>/dev/null); then printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v shasum >/dev/null 2>&1 && digest=$(shasum -a 256 "$1" 2>/dev/null); then printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v openssl >/dev/null 2>&1 && digest=$(openssl dgst -sha256 "$1" 2>/dev/null); then printf "%s\\n" "$digest" | sed \'s/^.*= //\'; return; fi',
  "  return 127",
  "}",
].join("\n");

// The same hash of standard input, read as it is (never reopened by path: a
// FIFO reopened after its writer finished would wait for another writer). The
// tool is chosen before reading, since input read once cannot be read again.
export const PORTABLE_SHA256_STDIN_FUNCTION = [
  "opengeni_sha256_stdin() {",
  '  if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum 2>/dev/null) || return 1; printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v shasum >/dev/null 2>&1; then digest=$(shasum -a 256 2>/dev/null) || return 1; printf "%s\\n" "$digest" | awk \'{print $1}\'; return; fi',
  '  if command -v openssl >/dev/null 2>&1; then digest=$(openssl dgst -sha256 2>/dev/null) || return 1; printf "%s\\n" "$digest" | sed \'s/^.*= //\'; return; fi',
  "  return 127",
  "}",
].join("\n");

// Descriptor confinement does not discover descriptor paths. That would require
// `lsof` on stock macOS, where it can block for many seconds on network-backed
// filesystems. Instead, every command opens the descriptor first, resolves the
// current path inside the physical root, then proves the resolved path and the
// already-open descriptor name the same inode before reading bytes. A swap
// before resolution fails the root/identity checks; a later swap cannot redirect
// the descriptor. Linux uses procfs + GNU stat and macOS uses devfs + BSD stat.
export const PORTABLE_DESCRIPTOR_FUNCTIONS = [
  "opengeni_fd_identity() {",
  '  fd="$1"',
  '  if identity=$(stat -Lc "%d:%i" -- "/proc/$$/fd/$fd" 2>/dev/null); then printf "%s" "$identity"; return; fi',
  // BSD exposes /dev/fd through devfs, so its device id differs from the
  // opened file even though the inode is preserved. The resolved descriptor
  // path is already root-confined; compare the portable inode on this branch.
  '  if identity=$(stat -f "%i" "/dev/fd/$fd" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  '  if [ -x /usr/bin/stat ] && identity=$(/usr/bin/stat -f "%i" "/dev/fd/$fd" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  "  return 1",
  "}",
  "opengeni_path_identity() {",
  '  if [ -e "/proc/$$/fd/3" ] && identity=$(stat -c "%d:%i" -- "$1" 2>/dev/null); then printf "%s" "$identity"; return; fi',
  '  if identity=$(stat -f "%i" "$1" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  '  if [ -x /usr/bin/stat ] && identity=$(/usr/bin/stat -f "%i" "$1" 2>/dev/null) && [[ "$identity" =~ ^[0-9]+$ ]]; then printf "%s" "$identity"; return; fi',
  "  return 1",
  "}",
  "opengeni_fd_size() {",
  '  fd="$1"',
  '  if size=$(stat -Lc "%s" -- "/proc/$$/fd/$fd" 2>/dev/null); then printf "%s" "$size"; return; fi',
  '  if size=$(stat -f "%z" "/dev/fd/$fd" 2>/dev/null) && [[ "$size" =~ ^[0-9]+$ ]]; then printf "%s" "$size"; return; fi',
  '  if [ -x /usr/bin/stat ] && size=$(/usr/bin/stat -f "%z" "/dev/fd/$fd" 2>/dev/null) && [[ "$size" =~ ^[0-9]+$ ]]; then printf "%s" "$size"; return; fi',
  "  return 1",
  "}",
].join("\n");

export const US = String.fromCharCode(0x1f); // \x1f unit sep — git-log field separator

export const RS = String.fromCharCode(0x1e); // \x1e record sep — git-log record separator

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// GNU realpath's `-e --` is not accepted by stock macOS. Require the candidate
// to exist ourselves, prefix relative option-like paths, and then use the
// common realpath invocation on both GNU and BSD implementations.
export const PORTABLE_REALPATH_EXISTING_FUNCTION = [
  'opengeni_realpath_existing() { local candidate="$1"',
  'case "$candidate" in /*) ;; *) candidate="./$candidate" ;; esac',
  '[ -e "$candidate" ] || [ -L "$candidate" ] || return 1',
  'realpath "$candidate"',
  "}",
].join("; ");
