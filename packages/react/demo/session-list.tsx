/* The chat list on its own (`@opengeni/react/session-list`) in a plain host
   product that keeps its own navigation, conversation, composer and new-chat
   page. The list is the real component over the real browser client; only the
   API behind `fetch` is a fixture (test/session-list-api.ts). The conversation
   is host markup on purpose: the list doesn't need Opengeni's.

   `?theme=dark` switches the host to dark, `&refuse=list` answers the open
   routes only (no pins, projects or search), `&empty=1` has no chats yet. */
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { OpenGeniProvider } from "@opengeni/react";
import { SessionListPanel } from "@opengeni/react/session-list";
import { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { createSessionListApi, LIST_CHATS, LIST_WORKSPACE } from "../test/session-list-api";
import "@opengeni/react/compiled.css";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const READS = new Set([
  "GET /v1/workspaces/:workspace/sessions",
  "GET /v1/workspaces/:workspace/sessions/:session",
]);
const empty = params.get("empty") === "1";
const api = createSessionListApi({
  empty,
  ...(params.get("refuse") === "list" ? { refuse: (request) => !READS.has(request) } : {}),
});
Object.assign(window, { sessionListApi: api });

const palette =
  theme === "dark"
    ? { page: "#161616", ink: "#ececec", muted: "#a3a3a3", line: "#2e2e2e", bubble: "#262626" }
    : { page: "#ffffff", ink: "#1d1d1b", muted: "#6b6b66", line: "#e7e7e4", bubble: "#f1f1ee" };
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.style.background = palette.page;
document.body.style.color = palette.ink;

const button = {
  border: `1px solid ${palette.line}`,
  background: "transparent",
  color: "inherit",
  borderRadius: 8,
  padding: "7px 12px",
  font: "inherit",
  cursor: "pointer",
} as const;

function Composer(props: { placeholder: string }) {
  return (
    <div
      style={{
        border: `1px solid ${palette.line}`,
        borderRadius: 12,
        padding: "12px 14px",
        display: "flex",
        justifyContent: "space-between",
        color: palette.muted,
      }}
    >
      <span>{props.placeholder}</span>
      <span aria-hidden="true">↑</span>
    </div>
  );
}

/** The host's own conversation: its markup, its composer. */
function HostConversation(props: { title: string; onBack: (() => void) | null }) {
  return (
    <main style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          padding: "14px 20px",
          borderBottom: `1px solid ${palette.line}`,
          fontWeight: 600,
        }}
      >
        {props.onBack ? (
          <button type="button" style={button} onClick={props.onBack}>
            ← Chats
          </button>
        ) : null}
        <span>{props.title}</span>
      </header>
      <div style={{ flex: 1, overflow: "auto", padding: 20 }}>
        <div style={{ maxWidth: 640, margin: "0 auto", display: "grid", gap: 16 }}>
          <p
            style={{
              margin: 0,
              justifySelf: "end",
              background: palette.bubble,
              borderRadius: 12,
              padding: "10px 14px",
            }}
          >
            A customer says they were charged twice. Can you check?
          </p>
          <p style={{ margin: 0, lineHeight: 1.6 }}>
            The order was charged twice, three seconds apart. I can refund the second payment and
            write to the customer. Shall I?
          </p>
        </div>
      </div>
      <div style={{ padding: "0 20px 20px" }}>
        <div style={{ maxWidth: 640, margin: "0 auto" }}>
          <Composer placeholder="Write a message" />
        </div>
      </div>
    </main>
  );
}

/** The host's own page for a new chat. */
function HostNewChat(props: { project: string | null; onBack: (() => void) | null }) {
  return (
    <main
      style={{
        flex: 1,
        minWidth: 0,
        display: "grid",
        alignContent: "center",
        padding: 20,
        gap: 16,
      }}
    >
      {props.onBack ? (
        <button type="button" style={{ ...button, justifySelf: "start" }} onClick={props.onBack}>
          ← Chats
        </button>
      ) : null}
      <h1 style={{ margin: 0, fontSize: 24, textAlign: "center" }}>
        {props.project ? "New chat in this project" : "What can I help with?"}
      </h1>
      <div style={{ width: "min(560px, 100%)", margin: "0 auto" }}>
        <Composer placeholder="Ask anything about the shop" />
      </div>
    </main>
  );
}

function HostApp() {
  const phone = window.innerWidth < 720;
  const [sessionId, setSessionId] = useState<string | null>(
    phone || empty ? null : LIST_CHATS.open,
  );
  const [newChat, setNewChat] = useState<{ project: string | null } | null>(null);
  const client = useMemo(
    () => new OpenGeniBrowserClient({ baseUrl: "/assistant", fetch: api.fetch }),
    [],
  );
  const showsList = !phone || (sessionId === null && newChat === null);
  const back = phone
    ? () => {
        setSessionId(null);
        setNewChat(null);
      }
    : null;
  return (
    <div
      style={{
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
        fontSize: 14,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 24,
          padding: "10px 16px",
          borderBottom: `1px solid ${palette.line}`,
        }}
      >
        <strong>Corner Shop</strong>
        {phone ? null : (
          <nav style={{ display: "flex", gap: 20, color: palette.muted }}>
            <span>Orders</span>
            <span>Products</span>
            <span style={{ color: palette.ink }}>Assistant</span>
          </nav>
        )}
        <button
          type="button"
          style={{ ...button, marginLeft: "auto" }}
          onClick={() => {
            setSessionId(null);
            setNewChat({ project: null });
          }}
        >
          New chat
        </button>
      </header>
      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <OpenGeniProvider client={client} workspaceId={LIST_WORKSPACE}>
          {showsList ? (
            <aside
              style={{
                width: phone ? "100%" : 288,
                flexShrink: 0,
                borderRight: phone ? undefined : `1px solid ${palette.line}`,
              }}
            >
              <SessionListPanel
                sessionId={sessionId}
                theme={theme}
                onOpenSession={(id) => {
                  setNewChat(null);
                  setSessionId(id);
                }}
                onNewSession={({ channelId }) => {
                  setSessionId(null);
                  setNewChat({ project: channelId ?? null });
                }}
              />
            </aside>
          ) : null}
        </OpenGeniProvider>
        {newChat ? (
          <HostNewChat project={newChat.project} onBack={back} />
        ) : sessionId ? (
          <HostConversation title={api.chat(sessionId)?.title ?? "Chat"} onBack={back} />
        ) : phone ? null : (
          <HostNewChat project={null} onBack={null} />
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<HostApp />);
