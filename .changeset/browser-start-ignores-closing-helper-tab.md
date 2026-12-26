---
"@opengeni/browserd": patch
---

Starting a browser no longer fails now and then because it picked a hidden helper tab that was still closing. Before, the start could end with "target session detached".
