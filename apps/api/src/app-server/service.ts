// The part of App server code that App sync runs. App server code imports App sync,
// so App sync loads this entry lazily (app-sync/context.ts).
export { appServerRunAnswer, appServerSyncCode } from "./run";
export { appServerSyncDataSources, appServerSyncVersionReplaced } from "./sync-version";
