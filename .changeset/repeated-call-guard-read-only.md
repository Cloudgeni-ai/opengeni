---
"@opengeni/runtime": patch
---

The guard against repeated identical tool calls stops only tools that are declared read-only. It used to skip the ninth identical call of any tool, so real actions that are the same each time, such as pressing Tab through a form or running the same command, were reported as skipped. A read-only call is still stopped only while its complete result stays the same; the special matching of command output headers is gone.
