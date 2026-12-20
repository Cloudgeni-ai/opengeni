/**
 * Where a fresh new chat runs before the person picks in "Runs on", for the
 * native apps: the same functions the web composer uses. No DOM, no React.
 */
export {
  newChatDefaultMachine,
  workspaceDefaultMachine,
  type WorkspaceDefaultMachine,
} from "./app/lib/workspace-default-machine";
