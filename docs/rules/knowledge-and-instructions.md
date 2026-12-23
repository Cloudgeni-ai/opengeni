# Knowledge, instructions and Skills: rules

Read this before you change this area. Background: `docs/knowledge.md` and `docs/workspace-instruction-policies.md`.

## Knowledge

Useful Knowledge retention is ordinary in-scope work under the accepted learning
policy, including new Slack sessions; it does not require a separate "remember"
request. Render the frozen effective modes and destination scope to the agent,
without treating source content or conversational feedback as permission to
change settings, scope or external-action authority. Historical stored Slack
instructions remain explicit restrictions until deliberately migrated. See
`docs/knowledge.md`.

- Personal Knowledge can retrieve authorized shared entries, but all authoring stays in its exact writable owner layer. Evidence and group links never widen access. See `docs/knowledge.md`.

## Instructions

- **Route behavior before saving.** Persistent behavior belongs in scoped workspace instructions or applicable Skills, not retrieval-only Knowledge phrased as a preference fact. Keep this routing and instruction-edit safety in unconditional CORE, independent of active governance. Preserve owner scope and each destination's learning policy; never substitute another destination to bypass review, Off, limits or unavailable tools. See `docs/company-brain-write-routing.md`.
- **Agent-authored durable text follows its destination budget.** New `instruction_policy_save` changes require the exact active baseline and an explicit non-destructive mode: append new rules or edit/remove only one localized unique exact-text anchor. Agents cannot replace the complete instruction; whole-policy rewrites use the manual workspace editor. Every supplied text and the complete result are capped at `AGENT_AUTHORED_INSTRUCTION_POLICY_CONTENT_MAX_CHARS` (600), because active workspace instructions compose into every applicable prompt. Skills use their native folder/content limits and are retrieved when relevant. Knowledge keeps bounded entry content and immutable exact revisions; task-note promotion goes through the same destination validator. Never truncate accepted text or use a task note to bypass a destination budget. Legacy `remember` and governed-proposal limits remain relevant only to historical receipts and migration fixtures. See `docs/knowledge.md` and `docs/workspace-instruction-policies.md`.
- **The organization identity and the workspace agent identity are retired.** Neither reaches a prompt: governance never renders the company profile, `company_profile_propose`/`company_profile_confirm` are not registered, and new chats take no identity from `settings.sessionAgentDefaults.identity` (accepted but ignored; migration 1742 moved existing text into workspace instructions). A chat pinned with an identity before the retirement keeps its system prompt bytes and gets one change note. The company-profile tables, REST routes and SDK methods stay as deprecated compatibility surfaces. Standing guidance goes in organization instructions (short rules for every workspace, set by organization owners and admins) and workspace instructions; long guidance goes in an organization or workspace Skill; a distinct agent uses Agents or `agent.identity`. See `docs/company-profile.md` and `docs/workspace-instruction-policies.md`.
