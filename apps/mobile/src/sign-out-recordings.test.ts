import { beforeEach, expect, mock, test } from "bun:test";
import {
  createMemoryRecordingChunkStore,
  type RecordingChunkStore,
} from "../../../packages/sdk/src/recordings";

/** The system alerts shown, and the button each is answered with. */
const alerts: Array<{ title: string; message: string }> = [];
/** The first button of each: what keeps the person signed in. */
const stays: string[] = [];
let answer: "stay" | "discard" = "stay";
mock.module("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      message: string,
      buttons: Array<{ text: string; onPress: () => void }>,
    ) => {
      alerts.push({ title, message });
      stays.push(buttons[0]!.text);
      expect(buttons[1]!.text).toBe("Discard and sign out");
      buttons[answer === "stay" ? 0 : 1]!.onPress();
    },
  },
}));
let store: RecordingChunkStore & { unreadableRecordings?: () => Promise<number> };
let photos = 0;
mock.module("@opengeni/react-native/recordings", () => ({
  expoRecordingChunkStore: () => store,
  forgetRecordingStore: () => undefined,
  unsentMeetingPhotos: () => {
    if (photos < 0) throw new Error("can't be read");
    return photos;
  },
}));
// Its own reading of the store, without the rest of the package.
const signOut = await import("../../../packages/react/src/meetings/sign-out-recordings");
mock.module("@opengeni/react/recordings", () => signOut);
const { prepareAccountRecordingsForSignOut } = await import("./sign-out-recordings");

const record = (recordingId: string) =>
  store.putRecording({ recordingId, ownerId: "work" } as never);

beforeEach(() => {
  alerts.length = 0;
  stays.length = 0;
  answer = "stay";
  photos = 0;
  store = createMemoryRecordingChunkStore();
});

test("with nothing unsent an account signs out without a question", async () => {
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  expect(alerts).toEqual([]);
});

test("unsent photos are asked about before they are deleted", async () => {
  photos = 2;
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  expect(alerts).toEqual([
    {
      title: "Photos haven't been uploaded",
      message: "2 meeting photos are only on this device. Signing out now deletes them.",
    },
  ]);
  // The server may have refused them, so no upload is promised.
  expect(stays).toEqual(["Stay signed in"]);
  answer = "discard";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
});

test("recordings and photos are asked about together, once", async () => {
  photos = 1;
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  expect(await store.listRecordings()).toHaveLength(1);
  answer = "discard";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  expect(alerts.map((alert) => alert.title)).toEqual([
    "Recordings and photos haven't been uploaded",
    "Recordings and photos haven't been uploaded",
  ]);
  expect(await store.listRecordings()).toEqual([]);
});

test("recordings alone keep their question", async () => {
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  expect(alerts.map((alert) => alert.title)).toEqual(["Recordings are still uploading"]);
  expect(stays).toEqual(["Wait for upload"]);
});

test("photos that can't be counted are asked about too", async () => {
  photos = -1;
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  answer = "discard";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  expect(alerts.map((alert) => alert.title)).toEqual([
    "Photos may not have been uploaded",
    "Photos may not have been uploaded",
    "Recordings are still uploading",
  ]);
  expect(alerts.at(-1)!.message).toBe(
    "A recording on this device hasn't finished uploading, and meeting photos can't be checked right now. Signing out now deletes anything that hasn't been uploaded.",
  );
  expect(stays.at(-1)).toBe("Stay signed in");
});

test("recordings that can't be read are asked about before they are deleted", async () => {
  const listed = store;
  // Damaged details leave a recording out of the list; an older store doesn't count them.
  store = { ...listed, unreadableRecordings: async () => 1 };
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  // The whole folder can't be read.
  const unreadable = async () => {
    throw new Error("can't be read");
  };
  store = { ...listed, listRecordings: unreadable, unreadableRecordings: unreadable };
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  photos = 1;
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  expect(alerts.map((alert) => alert.title)).toEqual([
    "Recordings may not have been uploaded",
    "Recordings are still uploading",
    "Recordings may not have been uploaded",
    "A photo hasn't been uploaded",
  ]);
  // What is known to be lost comes first, then what can't be checked.
  expect(alerts[1]!.message).toBe(
    "A recording on this device hasn't finished uploading, and some recordings can't be checked right now. Signing out now deletes anything that hasn't been uploaded.",
  );
  expect(alerts[3]!.message).toBe(
    "A meeting photo is only on this device, and some recordings can't be checked right now. Signing out now deletes anything that hasn't been uploaded.",
  );
  expect(new Set(stays)).toEqual(new Set(["Stay signed in"]));
  answer = "discard";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  expect(alerts).toHaveLength(5);
  photos = -1;
  await prepareAccountRecordingsForSignOut("work", true);
  expect(alerts.at(-1)!.title).toBe("Recordings and photos may not have been uploaded");
});

test("storage that never answers is asked about, and doesn't hold up signing out", async () => {
  const never = () => new Promise<never>(() => {});
  store = { ...store, listRecordings: never, unreadableRecordings: never };
  expect(await prepareAccountRecordingsForSignOut("work", true, 10)).toBe(false);
  answer = "discard";
  expect(await prepareAccountRecordingsForSignOut("work", true, 10)).toBe(true);
  // Only the check for damaged details hangs.
  store = { ...createMemoryRecordingChunkStore(), unreadableRecordings: never };
  expect(await prepareAccountRecordingsForSignOut("work", true, 10)).toBe(true);
  expect(alerts.map((alert) => alert.title)).toEqual([
    "Recordings may not have been uploaded",
    "Recordings may not have been uploaded",
    "Recordings may not have been uploaded",
  ]);
});

test("nothing is asked when the account itself is deleted", async () => {
  photos = 1;
  expect(await prepareAccountRecordingsForSignOut("work", false)).toBe(true);
  photos = -1;
  expect(await prepareAccountRecordingsForSignOut("work", false)).toBe(true);
  expect(alerts).toEqual([]);
});
