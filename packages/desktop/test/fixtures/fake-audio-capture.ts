// Stands in for the system audio helper in tests: reports a start, writes a
// ramp of float samples, and stops when stdin closes. FAKE_CAPTURE_MODE=error
// fails like a denied permission; =crash exits without saying why; =slow
// starts after 300 ms; =ask says macOS is asking, then starts after 300 ms;
// =ask-denied says macOS is asking, then fails as denied after 300 ms;
// =silent writes only silence; =late-sound writes silence, then the ramp
// (a quarter second of sound, like a chime) 300 ms later; =late-talk writes
// silence, then three and a half seconds of sound 300 ms later.
export {};

const mode = process.env.FAKE_CAPTURE_MODE ?? "ok";
const args = process.argv.slice(2).join(" ");
if (mode === "ask" || mode === "ask-denied") {
  process.stderr.write(`${JSON.stringify({ event: "awaiting_permission" })}\n`);
}
if (mode === "slow" || mode === "ask" || mode === "ask-denied") await Bun.sleep(300);
if (mode === "error" || mode === "ask-denied") {
  process.stderr.write(
    `${JSON.stringify({ event: "error", code: "permission_denied", message: "denied" })}\n`,
  );
  process.exit(1);
}
if (mode === "crash") process.exit(3);
process.stderr.write(
  `${JSON.stringify({ event: "started", sampleRate: 1000, channels: 1, backend: "fake", args })}\n`,
);
// 250 samples (a quarter second at 1 kHz) in odd-sized writes, so the reader
// has to join samples split across chunks.
const ramp = new Float32Array(250).map((_, index) => index / 1000);
function write(samples: Float32Array) {
  const bytes = Buffer.from(samples.buffer);
  for (let offset = 0; offset < bytes.length; offset += 37) {
    process.stdout.write(bytes.subarray(offset, Math.min(bytes.length, offset + 37)));
  }
}
if (mode === "silent" || mode === "late-sound" || mode === "late-talk") {
  write(new Float32Array(250));
}
else write(ramp);
if (mode === "late-sound") setTimeout(() => write(ramp), 300);
if (mode === "late-talk") {
  setTimeout(() => write(new Float32Array(3500).map((_, index) => 0.01 + (index % 250) / 1000)), 300);
}
process.stdin.on("data", () => undefined);
process.stdin.on("end", () => {
  process.stderr.write(
    `${JSON.stringify({ event: "stopped", droppedSamples: 0 })}\n`,
  );
  process.exit(0);
});
