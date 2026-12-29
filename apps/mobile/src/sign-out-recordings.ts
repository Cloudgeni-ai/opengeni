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

/** What an account still has only on this phone, and which part of it can't be checked now. */
type Unsent = {
  recordings: number;
  photos: number;
  /** There may be more recordings than `recordings`. */
  recordingsUnknown: boolean;
  photosUnknown: boolean;
};

/** What is known to be unsent, as a title and the start of a sentence; null when nothing is. */
function known({ recordings, photos }: Unsent): [title: string, clause: string] | null {
  if (recordings > 0 && photos > 0) {
    return [
      "Recordings and photos haven't been uploaded",
      "Recordings and meeting photos on this device haven't finished uploading",
    ];
  }
  if (recordings > 0) {
    return [
      "Recordings are still uploading",
      recordings === 1
        ? "A recording on this device hasn't finished uploading"
        : "Recordings on this device haven't finished uploading",
    ];
  }
  if (photos > 0) {
    return photos === 1
      ? ["A photo hasn't been uploaded", "A meeting photo is only on this device"]
      : ["Photos haven't been uploaded", `${photos} meeting photos are only on this device`];
  }
  return null;
}

/** States what is known first, then what can't be checked. */
function question(unsent: Unsent): [title: string, message: string] {
  const { recordings, photos, recordingsUnknown, photosUnknown } = unsent;
  const sure = known(unsent);
  if (sure) {
    const [title, clause] = sure;
    if (!recordingsUnknown && !photosUnknown) {
      return [
        title,
        `${clause}. Signing out now deletes ${recordings + photos === 1 ? "it" : "them"}.`,
      ];
    }
    const unknown =
      recordingsUnknown && photosUnknown
        ? "some recordings and photos"
        : recordingsUnknown
          ? "some recordings"
          : "meeting photos";
    return [
      title,
      `${clause}, and ${unknown} can't be checked right now. Signing out now deletes anything that hasn't been uploaded.`,
    ];
  }
  if (recordingsUnknown && photosUnknown) {
    return [
      "Recordings and photos may not have been uploaded",
      "Some recordings or meeting photos on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
    ];
  }
  return recordingsUnknown
    ? [
        "Recordings may not have been uploaded",
        "Recordings on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
      ]
    : [
        "Photos may not have been uploaded",
        "Meeting photos on this device can't be checked right now. Signing out now deletes any that haven't been uploaded.",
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
            unsent.photos > 0 || unsent.photosUnknown || unsent.recordingsUnknown
              ? "Stay signed in"
              : "Wait for upload",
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
  const counted = photosOf(accountId);
  const photos = { photos: counted ?? 0, photosUnknown: counted === null };
  const checking = hasUnreadableRecordings(store, readMilliseconds);
  let asked = false;
  const goAhead = await prepareRecordingsForSignOut(accountId, {
    store,
    readMilliseconds,
    prompt: async ({ recordings, unreadable }) => {
      asked = true;
      const recordingsUnknown = (await checking) || unreadable === true;
      return await askAboutUnsent({ recordings, recordingsUnknown, ...photos });
    },
  });
  if (!goAhead || asked) return goAhead;
  const recordingsUnknown = await checking;
  if (counted === 0 && !recordingsUnknown) return true;
  return (await askAboutUnsent({ recordings: 0, recordingsUnknown, ...photos })) === "discard";
}

/** After an account signed out: delete its recordings and photos, half-written files included. */
export function forgetAccountRecordings(accountId: string): void {
  try {
    forgetRecordingStore(accountId);
  } catch {
    // The folder is gone or can't be read; nothing more to remove.
  }
}
