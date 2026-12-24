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
  unsentMeetingPhotos,
} from "@opengeni/react-native/recordings";

/** What an account still has only on this phone; `photos` is null when they can't be counted. */
type Unsent = { recordings: number; photos: number | null };

function question({ recordings, photos }: Unsent): [title: string, message: string] {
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
 * Waiting is only promised for recordings: the server may have refused a photo.
 */
export function askAboutUnsent(unsent: Unsent): Promise<SignOutRecordingsChoice> {
  return new Promise((resolve) => {
    const [title, message] = question(unsent);
    Alert.alert(
      title,
      message,
      [
        {
          text: unsent.photos === 0 ? "Wait for upload" : "Stay signed in",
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

/**
 * Before an account signs out: true to go ahead (nothing unsent, or the
 * person discarded it), false when they chose to wait for the upload. Asked
 * once, about recordings and meeting photos together. With `ask: false`
 * whatever is unsent is discarded without asking.
 */
export async function prepareAccountRecordingsForSignOut(
  accountId: string,
  ask: boolean,
): Promise<boolean> {
  const store = expoRecordingChunkStore(accountId);
  if (!ask) return await prepareRecordingsForSignOut(accountId, { store, ask: false });
  const photos = photosOf(accountId);
  let asked = false;
  const goAhead = await prepareRecordingsForSignOut(accountId, {
    store,
    prompt: ({ recordings }) => {
      asked = true;
      return askAboutUnsent({ recordings, photos });
    },
  });
  if (!goAhead || asked || photos === 0) return goAhead;
  return (await askAboutUnsent({ recordings: 0, photos })) === "discard";
}

/** After an account signed out: delete its recordings and photos, half-written files included. */
export function forgetAccountRecordings(accountId: string): void {
  try {
    forgetRecordingStore(accountId);
  } catch {
    // The folder is gone or can't be read; nothing more to remove.
  }
}
