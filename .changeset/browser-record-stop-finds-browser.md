---
"@opengeni/runtime": patch
---

Stopping a browser recording by its recording ID alone now works after the chat has switched browsers. A stop without a browser went to the browser the chat used last, so once an agent had acted in another browser after starting the recording, the stop failed with "recording not found" although the recording was still running. When that happens, the stop now asks this chat's other open browsers which one holds the recording, with a read that stops nothing, and stops and saves it there. A stop that names its browser is unchanged.
