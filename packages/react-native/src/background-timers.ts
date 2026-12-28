import { AppRegistry, Platform } from "react-native";

/** The same name as in the native BackgroundTimers.kt. */
const TASK = "OpenGeniBackgroundTimers";

let registered = false;

/**
 * Let Android keep JavaScript timers running while a call or a recording goes
 * on in the background. React Native stops them when the app leaves the
 * screen, unless a headless task runs. The native side starts this task with
 * the call or recording and finishes it with it, so the task itself never
 * ends. iOS keeps timers running and needs none.
 */
export function keepTimersInBackground(): void {
  if (registered || Platform.OS !== "android") return;
  registered = true;
  AppRegistry.registerHeadlessTask(TASK, () => () => new Promise<void>(() => undefined));
}
