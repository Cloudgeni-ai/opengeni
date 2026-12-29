---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

One internal update that a chat can never take in, such as a child's result, no longer stops the whole chat. Only that update is dropped: the chat takes in its other updates and the person's waiting messages as usual, and goes idle when nothing is left. The drop is logged and counted with its kind and error class. If it can't be told which update was the problem, the chat fails as before, but its updates now stay pending and are read with the next message instead of being lost. An agent's message or Steer sent for a suspended person is refused, and a turn that is already running goes on without it. Results and goals that name them still run, also in a chat with their personal GitHub repository, without that person's own connections, where they could fail before.
