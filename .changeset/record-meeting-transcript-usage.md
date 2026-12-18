---
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

Record one usage row for every meeting transcript, also when nobody is charged for it (credit billing off, or the workspace's own key): the audio sent to the model and its estimated provider cost, under the meeting's recording and version.
