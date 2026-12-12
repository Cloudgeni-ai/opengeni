---
---

The Connected Machine gh proxy's teardown test passes on macOS again. macOS refuses to set a read timeout on a socket whose other end the teardown has already closed, which is the very end the test checks for. Product behaviour is unchanged.
