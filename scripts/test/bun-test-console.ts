// Bun 1.5's test runner console has no console.timeStamp, although `bun run`
// has one. React's development build checks for it once, as it loads, to turn
// on its Performance tracks (performance.measure with devtools details), which
// some tests observe. Restore a no-op before any test file loads React. A
// preload is needed: Bun evaluates CommonJS dependencies such as react-dom
// before a test file's own module body, so a shim imported by the test is too
// late.
const testConsole = console as Console & { timeStamp?: (...args: unknown[]) => void };
if (typeof testConsole.timeStamp !== "function") testConsole.timeStamp = () => {};

// Each time a module arrives, Bun 1.5 walks its whole graph of imports that are
// still loading. Hundreds of server modules import the contracts, so a test
// that reaches the contracts through them pays for that walk again and again.
// Loading the contracts first takes about a tenth off the start-up of such a
// test. Packages whose tests rarely load them would only pay for it.
if (/\/(?:apps\/(?:api|worker)|packages\/core)\/test\//u.test(Bun.main)) {
  await import("../../packages/contracts/src/index");
}
