import { beforeEach, expect, mock, test } from "bun:test";
import {
  createMemoryRecordingChunkStore,
  type RecordingChunkStore,
} from "../../../packages/sdk/src/recordings";

/** The system alerts shown, and the button each is answered with. */
const alerts: Array<{ title: string; message: string }> = [];
let answer = "Wait for upload";
mock.module("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      message: string,
      buttons: Array<{ text: string; onPress: () => void }>,
    ) => {
      alerts.push({ title, message });
      buttons.find((button) => button.text === answer)?.onPress();
    },
  },
}));
let store: RecordingChunkStore;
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
  answer = "Wait for upload";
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
  answer = "Discard and sign out";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
});

test("recordings and photos are asked about together, once", async () => {
  photos = 1;
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  expect(await store.listRecordings()).toHaveLength(1);
  answer = "Discard and sign out";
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
});

test("photos that can't be counted are asked about too", async () => {
  photos = -1;
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(false);
  answer = "Discard and sign out";
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  await record("rec");
  expect(await prepareAccountRecordingsForSignOut("work", true)).toBe(true);
  expect(alerts.map((alert) => alert.title)).toEqual([
    "Photos may not have been uploaded",
    "Photos may not have been uploaded",
    "Recordings and photos haven't been uploaded",
  ]);
});

test("nothing is asked when the account itself is deleted", async () => {
  photos = 1;
  expect(await prepareAccountRecordingsForSignOut("work", false)).toBe(true);
  photos = -1;
  expect(await prepareAccountRecordingsForSignOut("work", false)).toBe(true);
  expect(alerts).toEqual([]);
});
