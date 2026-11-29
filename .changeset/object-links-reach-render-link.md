---
"@opengeni/react": minor
"@opengeni/api-router": patch
---

Opengeni object links (`artifact:`, `sandbox:`, `session:`, `meeting:`) now reach a host's `renderLink` too, after `resolveLink`, with `target` (what the link names, such as `{ kind: "meeting", recordingId }`) and `resolution` (how the resolvers would open it, or `null`), so a host can draw a meeting or chat as its own chip. Returning `undefined` keeps Opengeni's drawing. A renderer that draws every link it is given now also draws object links: return `undefined` when `link.target` is set to keep the old behaviour.

`meeting_update` is all or nothing: a refused speaker (such as an unknown `personId`) no longer leaves a new title or sharing saved.
