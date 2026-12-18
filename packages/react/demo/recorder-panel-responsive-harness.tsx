/* The meeting recorder in columns of different widths inside one wide window,
   as a host side panel, a split view or a narrow desktop window shows it: the
   recorder must follow its own width, not the window's.

   `?theme=dark` for dark mode. `?audio=tab` shows the "Include a tab's audio"
   choice (desktop Chrome); `?audio=none` hides it. `?state=recording` shows a
   recording in progress instead of the idle form. `?widths=360,570,960`
   picks the column widths. */
import { createRoot } from "react-dom/client";
import { RecorderPanel } from "@opengeni/react/meetings";
import type { MeetingRecorder } from "@opengeni/react/meetings-recorder";
import "@opengeni/react/compiled.css";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const tabAudio = params.get("audio") !== "none";
const recording = params.get("state") === "recording";
const widths = (params.get("widths") ?? "360,480,570,720,960")
  .split(",")
  .map(Number)
  .filter((width) => Number.isFinite(width) && width > 0);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.style.margin = "0";
document.body.style.background = theme === "dark" ? "#1a1a19" : "#ffffff";
document.body.style.color = theme === "dark" ? "#ececec" : "#1d1d1b";

const recorder = {
  state: recording ? "recording" : "idle",
  recordingId: recording ? "recording-1" : null,
  title: recording ? "Weekly planning" : null,
  elapsedMilliseconds: 754_000,
  tracks: recording
    ? [
        { trackNumber: 1, source: "microphone", lost: null },
        ...(tabAudio ? [{ trackNumber: 2, source: "system", lost: null }] : []),
      ]
    : [],
  upload: recording ? { created: true, pendingBytes: 0, uploadedBytes: 0 } : null,
  error: null,
  live: null,
  supported: true,
  systemAudioSupported: tabAudio,
  systemAudioKind: tabAudio ? "display" : null,
  recovered: [],
  uploads: {},
  retryUpload: () => false,
  start: async () => {},
  pause: () => {},
  resume: () => {},
  stop: async () => {},
  discard: async () => {},
  rename: async () => {},
  reopenTrack: async () => {},
  levels: () => ({}),
} as unknown as MeetingRecorder;

function Harness() {
  return (
    <main style={{ display: "grid", gap: 24, padding: 24, fontFamily: "system-ui, sans-serif" }}>
      {widths.map((width) => (
        <section key={width} data-width={width} style={{ width }}>
          <p style={{ margin: "0 0 8px", fontSize: 12, opacity: 0.6 }}>{width} px column</p>
          <RecorderPanel recorder={recorder} onOpenNotes={() => {}} />
        </section>
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
