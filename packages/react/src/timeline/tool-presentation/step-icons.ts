import { mcpToolLeaf } from "../tool-display-name";
import { type ToolStepId, builtInToolStep } from "../tool-steps";
import type { ToolIconKind } from "./types";

/**
 * The icon for each built-in step. Tools that read as the same step share its
 * icon, so a row's icon always matches its words ("Opened the browser" draws
 * the browser). Typed as a full record: a new step without an icon fails to
 * compile.
 */
const TOOL_STEP_ICONS: Readonly<Record<ToolStepId, ToolIconKind>> = {
  // Chats, goals and notifications
  nameChat: "rename",
  saveBotTemplate: "rename",
  saveAgentPlan: "rename",
  notify: "bell",
  callYou: "phone",
  withdrawNotification: "bell",
  updateCards: "inbox",
  updateTasks: "sessions",
  readTasks: "sessions",
  tidyInbox: "inbox",
  setGoal: "target",
  noteProgress: "target",
  completeGoal: "target",
  setWaitingOn: "wait",
  updateLinks: "share",
  pauseGoal: "target",
  resumeGoal: "target",
  wait: "wait",
  askYou: "question",
  askForHelp: "help",
  // Notes, knowledge and instructions
  checkNotes: "brain",
  checkMeetings: "record",
  saveMeetingNotes: "record",
  updateMeeting: "record",
  saveNote: "brain",
  archiveNote: "brain",
  proposeUpdate: "brain",
  confirmUpdate: "brain",
  updateInstructions: "brain",
  coordinateWork: "sessions",
  // Guides (Skills)
  readGuide: "skill",
  findGuides: "skill",
  saveGuide: "skill",
  removeGuide: "skill",
  // Computers
  findComputers: "server",
  switchComputer: "server",
  useComputer: "server",
  setUpComputer: "server",
  removeComputer: "server",
  runCommand: "terminal",
  runCode: "code",
  editFile: "file-diff",
  lookAtImage: "image",
  searchCode: "search",
  searchFiles: "file-search",
  openFile: "file",
  // Screens and the browser
  checkScreens: "screen",
  openScreen: "screen",
  lookAtScreen: "screen",
  useScreen: "screen",
  enableScreenControl: "screen",
  useClipboard: "clipboard",
  openBrowser: "browser",
  useBrowser: "browser",
  readPage: "browser",
  readToolOutput: "file",
  lookAtPage: "browser",
  workInBrowser: "browser",
  download: "download",
  recordBrowser: "record",
  signIn: "sign-in",
  manageSignIns: "sign-in",
  shareBrowser: "share",
  workInExcel: "spreadsheet",
  // Projects, other chats and helpers
  checkProjects: "folder",
  organizeProjects: "folder",
  checkSidebar: "folder",
  updateSidebar: "folder",
  checkChats: "sessions",
  chooseChat: "sessions",
  checkProgress: "progress",
  changeModel: "model",
  startHelper: "helper",
  messageAssistant: "sessions",
  manageChat: "sessions",
  // Workspace administration and setup
  manageWorkspace: "settings",
  manageSetup: "server-cog",
  checkModels: "model",
  // Passwords and settings
  findPassword: "key",
  savePassword: "key",
  deletePassword: "key",
  checkSettings: "settings",
  updateSettings: "settings",
  // Tools and connections
  findTools: "package-search",
  useTool: "plug",
  requestAccess: "plug",
  listRepositories: "git",
  attachRepository: "git",
  // Web, images and video
  searchWeb: "search",
  createImage: "image",
  createVideo: "video",
  // Social accounts
  checkAccounts: "share",
  readPosts: "share",
  syncPosts: "share",
  replyToPost: "share",
  // Scheduled tasks
  checkSchedules: "calendar",
  checkEvents: "calendar",
  changeEventSource: "calendar",
  createSchedule: "calendar",
  updateSchedule: "calendar",
  runSchedule: "calendar",
  // Slack
  readSlack: "message",
  postSlack: "message",
  deleteMessage: "message",
  // Accounting
  readAccounting: "accounting",
  updateAccounting: "accounting",
  // Documents, files and Sites
  searchDocuments: "file-search",
  checkDocuments: "document",
  createDocument: "document",
  editDocument: "document",
  exportDocument: "document",
  restoreDocument: "document",
  archiveDocument: "archive",
  shareFile: "attachment",
  checkSite: "site",
  updateSite: "site",
};

/**
 * The icon for a tool by name: a built-in tool draws its step's icon; other
 * tools fall back to their family's icon, then the generic wrench.
 */
export function genericToolIconKind(name: string): ToolIconKind {
  const leaf = mcpToolLeaf(name);
  const step = builtInToolStep(leaf);
  if (step) return TOOL_STEP_ICONS[step];
  return leaf.startsWith("goal_")
    ? "target"
    : leaf.startsWith("memory_") || leaf.startsWith("knowledge_")
      ? "brain"
      : leaf.startsWith("session_") || leaf.startsWith("sessions_")
        ? "sessions"
        : leaf.startsWith("sandbox") || leaf.startsWith("connected_machine_")
          ? "server"
          : leaf.startsWith("rig_")
            ? "server-cog"
            : leaf.startsWith("scheduled_")
              ? "calendar"
              : leaf.startsWith("artifacts_") || leaf.startsWith("editable_artifact_")
                ? "document"
                : leaf.startsWith("site_")
                  ? "site"
                  : leaf.startsWith("browser_")
                    ? "browser"
                    : leaf.startsWith("computer_") || leaf.startsWith("cua_")
                      ? "screen"
                      : leaf.startsWith("secret_")
                        ? "key"
                        : leaf.startsWith("social_") ||
                            leaf.startsWith("x_") ||
                            leaf.startsWith("reddit_")
                          ? "share"
                          : leaf.startsWith("slack_")
                            ? "message"
                            : leaf.startsWith("github_")
                              ? "git"
                              : leaf.startsWith("variable_") || leaf.startsWith("environment_")
                                ? "settings"
                                : leaf.includes("document")
                                  ? "file-search"
                                  : leaf.startsWith("skill_")
                                    ? "skill"
                                    : "wrench";
}
