import { MAC_FOLDERS_ALLOWED_ENV } from "@opengeni/sdk/this-computer";
import { shellQuote } from "@opengeni/contracts/values";

/**
 * Folders of a macOS home folder that macOS guards with a privacy prompt:
 * Desktop, Documents and Downloads (Files and Folders), Pictures (Photos),
 * Music and Movies (Apple Music and the media library), Library (Contacts,
 * Calendars, Reminders, Mail, Messages, iCloud Drive and other apps' data)
 * and the Trash. A Connected Mac's agent works from the owner's home folder
 * and runs as the Opengeni app, so the first read of each one shows the owner
 * a prompt in the app's name. Automatic whole-workspace walks therefore skip
 * them there; a path the agent names explicitly is still read.
 */
export const MAC_HOME_PRIVACY_GUARDED_DIRS: readonly string[] = [
  "Desktop",
  "Documents",
  "Downloads",
  "Library",
  "Movies",
  "Music",
  "Pictures",
  ".Trash",
];

/**
 * The guarded folders the desktop app's own setup asks macOS about ("Desktop,
 * Documents and Downloads"). Each one the owner allowed opens without a
 * prompt, so whole-workspace walks include it again: the app's hosted agent
 * has `MAC_FOLDERS_ALLOWED_ENV` naming a directory with a file of that name.
 */
export const MAC_HOME_FILES_DIRS: readonly string[] = ["Desktop", "Documents", "Downloads"];

/** The guarded folders no setup step asks about, skipped always. */
const MAC_HOME_ALWAYS_SKIPPED = MAC_HOME_PRIVACY_GUARDED_DIRS.filter(
  (dir) => !MAC_HOME_FILES_DIRS.includes(dir),
);

/**
 * Bash that sets `mac_home_guarded=1` when the command runs from a macOS home
 * folder: the user's `$HOME`, or a direct child of `/Users`. It reads only
 * `uname` and the working directory's own path, so it never touches a guarded
 * folder itself, and is `0` on every other box. `mac_home_skip` then lists the
 * guarded folders to leave out: all of them, less each of Desktop, Documents
 * and Downloads the owner has allowed the app to open.
 */
export const MAC_HOME_GUARD_DETECT = [
  "mac_home_guarded=0",
  "mac_home_skip=()",
  'if [ "$(uname -s 2>/dev/null)" = Darwin ]; then',
  "mac_home_here=$(pwd -P 2>/dev/null)",
  'mac_home_user=$(cd "${HOME:-/nonexistent}" 2>/dev/null && pwd -P)',
  'if [ -n "$mac_home_here" ] && [ "$mac_home_here" = "$mac_home_user" ]; then mac_home_guarded=1; fi',
  'case "$mac_home_here" in /Users/*/*) ;; /Users/?*) mac_home_guarded=1 ;; esac',
  "fi",
  'if [ "$mac_home_guarded" = 1 ]; then',
  `mac_home_skip=(${MAC_HOME_ALWAYS_SKIPPED.map(shellQuote).join(" ")})`,
  `for mac_home_dir in ${MAC_HOME_FILES_DIRS.map(shellQuote).join(" ")}; do`,
  `if [ -z "\${${MAC_FOLDERS_ALLOWED_ENV}:-}" ] || [ ! -e "\$${MAC_FOLDERS_ALLOWED_ENV}/$mac_home_dir" ]; then mac_home_skip+=("$mac_home_dir"); fi`,
  "done",
  "fi",
].join("\n");
