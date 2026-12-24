// Recordings and meeting photos an account leaves on the phone when it signs
// out (CASA 6.6.1). Each account's unsent audio and photos are in its own
// folders; signing out first asks whether to wait for the upload or discard
// them, and once the sign-out goes ahead the folders are deleted.
import { Alert } from "react-native";
import {
  prepareRecordingsForSignOut,
  type SignOutRecordingsChoice,
} from "@opengeni/react/recordings";
import {
  expoRecordingChunkStore,
  forgetRecordingStore,
  type FileRecordingChunkStore,
  unsentMeetingPhotos,
} from "@opengeni/react-native/recordings";

/** What an account still has only on this phone; null when it can't be counted. */
type Unsent = { recordings: number | null; photos: number | null };

function question({ recordings, photos }: Unsent): [title: string, message: string] {
  if (recordings === null) {
    return photos === 0
      ? [
          "Recordings may not have been uploaded",
          "Recordings on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
        ]
      : [
          "Recordings and photos may not have been uploaded",
          "Some recordings or meeting photos on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
        ];
  }
  if (photos === 0) {
    return [
      "Recordings are still uploading",
      recordings === 1
        ? "A recording on this device hasn't finished uploading. Signing out now deletes it."
        : "Recordings on this device haven't finished uploading. Signing out now deletes them.",
    ];
  }
  if (photos === null && recordings === 0) {
    return [
      "Photos may not have been uploaded",
      "Meeting photos on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
    ];
  }
  if (recordings === 0) {
    return [
      photos === 1 ? "A photo hasn't been uploaded" : "Photos haven't been uploaded",
      photos === 1
        ? "A meeting photo is only on this device. Signing out now deletes it."
        : `${photos} meeting photos are only on this device. Signing out now deletes them.`,
    ];
  }
  return [
    "Recordings and photos haven't been uploaded",
    "Recordings and meeting photos on this device haven't finished uploading. Signing out now deletes them.",
  ];
}

/**
 * The question, as the system alert: stay signed in, or discard and sign out.
 * Waiting is only promised for recordings that can be read: the server may have
 * refused a photo.
 */
export function askAboutUnsent(unsent: Unsent): Promise<SignOutRecordingsChoice> {
  return new Promise((resolve) => {
    const [title, message] = question(unsent);
    Alert.alert(
      title,
      message,
      [
        {
          text:
            unsent.photos === 0 && unsent.recordings !== null
              ? "Wait for upload"
              : "Stay signed in",
          style: "cancel",
          onPress: () => resolve("wait"),
        },
        {
          text: "Discard and sign out",
          style: "destructive",
          onPress: () => resolve("discard"),
        },
      ],
      { cancelable: true, onDismiss: () => resolve("wait") },
    );
  });
}

function photosOf(accountId: string): number | null {
  try {
    return unsentMeetingPhotos(accountId);
  } catch {
    // The folder can't be read right now, so there may be some.
    return null;
  }
}

/** Storage that doesn't answer for this long counts as storage that can't be read. */
const READ_MILLISECONDS = 10_000;

/** Whether some recordings can't be read, so signing out would delete audio nobody was asked about. */
async function hasUnreadableRecordings(
  store: FileRecordingChunkStore,
  milliseconds: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<number>((resolve) => {
    timer = setTimeout(() => resolve(1), milliseconds);
  });
  try {
    return ((await Promise.race([store.unreadableRecordings?.(), late])) ?? 0) > 0;
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Before an account signs out: true to go ahead (nothing unsent, or the
 * person discarded it), false when they chose to wait for the upload. Asked
 * once, about recordings and meeting photos together. With `ask: false`
 * whatever is unsent is discarded without asking.
 */
export async function prepareAccountRecordingsForSignOut(
  accountId: string,
  ask: boolean,
  readMilliseconds = READ_MILLISECONDS,
): Promise<boolean> {
  const store = expoRecordingChunkStore(accountId);
  if (!ask) {
    return await prepareRecordingsForSignOut(accountId, { store, ask: false, readMilliseconds });
  }
  const photos = photosOf(accountId);
  const checking = hasUnreadableRecordings(store, readMilliseconds);
  let asked = false;
  const goAhead = await prepareRecordingsForSignOut(accountId, {
    store,
    readMilliseconds,
    prompt: async ({ recordings, unreadable }) => {
      asked = true;
      const damaged = await checking;
      return await askAboutUnsent({
        recordings: unreadable || damaged ? null : recordings,
        photos,
      });
    },
  });
  if (!goAhead || asked) return goAhead;
  const damaged = await checking;
  if (photos === 0 && !damaged) return true;
  return (await askAboutUnsent({ recordings: damaged ? null : 0, photos })) === "discard";
}

/** After an account signed out: delete its recordings and photos, half-written files included. */
export function forgetAccountRecordings(accountId: string): void {
  try {
    forgetRecordingStore(accountId);
  } catch {
    // The folder is gone or can't be read; nothing more to remove.
  }
}
