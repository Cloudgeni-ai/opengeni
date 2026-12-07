---
"@opengeni/sdk": patch
---

Voice calls no longer crash React Native apps when realtime messages arrive.

- The realtime data channels (the WebSocket voice transport and the hosted Azure Live channel) built their events with `new Event` and `new MessageEvent`. React Native's Hermes runtime has no `MessageEvent`, so the first realtime message threw `ReferenceError: Property 'MessageEvent' doesn't exist`.
- Both channels now dispatch through one shared event target that needs no DOM event globals. Listeners still receive an event whose `type` is `"message"` and whose `data` is the JSON text, and `addEventListener`/`removeEventListener` (with `once`, `signal` and listener objects) behave as before in browsers.
- Abort and timeout errors on the realtime, request and stream paths no longer call `new DOMException`, which React Native also lacks. Where it is missing they are an `Error` with the same name (`AbortError` or `TimeoutError`), so `isAbortError` and name checks are unchanged, and `isAbortError` itself no longer fails there.
