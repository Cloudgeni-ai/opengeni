// The words of the card that asks whether to record a call, or offers to
// join a calendar meeting about to start. English unless
// the app gives its own, so an app in another language passes `words` to
// `createMeetingDetection`.

export interface MeetingWords {
  /** The card's window title, for window lists and screen readers. */
  title: string;
  /** Asked when a call starts. */
  recordQuestion: string;
  /** Why it asks, for a browser. `{app}` is its name, e.g. "Google Chrome". */
  browserStarted: string;
  /** Why it asks, for a call app. `{app}` is its name, e.g. "Zoom". */
  callStarted: string;
  /** Starts recording the call. */
  record: string;
  /** Closes the question without recording. */
  notNow: string;
  /** Asked when the call being recorded ends. */
  stopQuestion: string;
  /** Why it asks. `{app}` is the call's app. */
  callEnded: string;
  /**
   * Why it asks, when the app has several accounts: `{where}` names the one
   * that records. Added later; without it the card says `callEnded`.
   */
  callEndedIn?: string;
  /** Stops the recording. */
  stop: string;
  /** Closes the question and keeps recording. */
  keepRecording: string;
  /**
   * No longer shown: the calendar alone no longer asks whether the meeting is
   * over (see `callQuiet`).
   */
  calendarEnded?: string;
  /**
   * Why it asks when the call still holds the microphone, the calendar
   * meeting has ended and nobody else has been heard for `{minutes}` minutes.
   * Added later, so an app's own words may lack it and the English is shown.
   */
  callQuiet?: string;
  /** Said when nobody answered whether the meeting was over, so its recording stopped. */
  autoStopped?: string;
  /** Why it stopped. `{minutes}`: how long nobody answered. */
  autoStoppedReason?: string;
  /**
   * Said when a call started recording without asking. Added later, so an
   * app's own words may lack it and the English is shown.
   */
  recordingStarted?: string;
  /** Why it is recording. `{app}` is the call's app. */
  callRecording?: string;
  /** Closes the card and keeps recording. */
  ok?: string;
  /**
   * A reminder before a calendar meeting. Added later, so an app's own words
   * may lack them and the English is shown. When it starts: `{minutes}`.
   * Reminders show 30 seconds before the start, so the card says
   * `startingNow`; `startsIn` is no longer shown.
   */
  startsIn?: string;
  startingNow?: string;
  /** It started `{minutes}` ago. */
  startedAgo?: string;
  /** The reminder's title for an event without one. */
  untitledMeeting?: string;
  /**
   * The reminder's title for a private event: the card floats over a screen
   * being shared, so it doesn't name it.
   */
  privateMeeting?: string;
  /**
   * The name a recording started from a call gets, e.g. "{app}-møte"; `{app}`
   * is the call's app. Added later: without it, a host's own `untitledMeeting`
   * names the recording, and the English words keep each app's own name
   * ("Teams meeting", "Slack huddle"). A browser call is `untitledMeeting`.
   */
  callTitle?: string;
  /** The reminder card's window title, read out by screen readers. */
  reminderTitle?: string;
  /** Opens the meeting and starts recording it. */
  joinAndStart?: string;
  /** Opens the meeting, stops the recording going on and starts this one's. */
  joinAndSwitch?: string;
}

export const ENGLISH_MEETING_WORDS: Required<MeetingWords> = {
  title: "Meeting detected",
  recordQuestion: "Record this meeting?",
  browserStarted: "{app} is using your microphone.",
  callStarted: "A call in {app} started.",
  record: "Record",
  notNow: "Not now",
  stopQuestion: "Meeting over?",
  callEnded: "{app} stopped using your microphone. Still recording.",
  callEndedIn: "{app} stopped using your microphone. Still recording in {where}.",
  stop: "Stop recording",
  keepRecording: "Keep recording",
  calendarEnded: "The meeting on your calendar has ended. Still recording.",
  callQuiet: "Nobody else has been heard for {minutes} minutes. Still recording.",
  autoStopped: "Recording stopped",
  autoStoppedReason: "The meeting seemed over, with no answer for {minutes} minutes.",
  recordingStarted: "Recording this call",
  callRecording: "A call in {app} started, so it's being recorded.",
  ok: "OK",
  startsIn: "Starts in {minutes} min",
  startingNow: "Starting now",
  startedAgo: "Started {minutes} min ago",
  untitledMeeting: "Meeting",
  privateMeeting: "Private meeting",
  callTitle: "{app} meeting",
  reminderTitle: "Upcoming meeting",
  joinAndStart: "Join and start recording",
  joinAndSwitch: "Join and record this one",
};

/** `template` with each `{name}` replaced. */
export function fillMeetingWords(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}
