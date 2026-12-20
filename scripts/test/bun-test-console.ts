// Bun 1.5's test runner console has no console.timeStamp, although `bun run`
// has one. React's development build checks for it once, as it loads, to turn
// on its Performance tracks (performance.measure with devtools details), which
// some tests observe. Restore a no-op before any test file loads React. A
// preload is needed: Bun evaluates CommonJS dependencies such as react-dom
// before a test file's own module body, so a shim imported by the test is too
// late.
const testConsole = console as Console & { timeStamp?: (...args: unknown[]) => void };
if (typeof testConsole.timeStamp !== "function") testConsole.timeStamp = () => {};
