import { sharedAudioRedirect } from "@opengeni/react-native/meetings";
import { noteRequestedLink } from "@/sign-in-return";

/*
 * A phone call recording, voice memo or other audio file shared to the app
 * arrives as a link to the file. Open Meetings, where the recorder imports it,
 * instead of looking for a screen by that name. Every other link is routed as
 * it always was. A link to a screen that needs an account is noted, so it
 * still opens after signing in when no account was signed in.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  const routed = sharedAudioRedirect(path) ?? path;
  noteRequestedLink(routed);
  return routed;
}
