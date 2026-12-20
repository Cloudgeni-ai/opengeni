---
"@opengeni/db": patch
---

A worker waiting on subscription capacity now wakes its parent agent only when its wait changes: when it starts, when its reason or explanation changes, or when a real reset becomes known, moves later or passes. A recheck time that moves at every check no longer sends the parent a new notice or adds a waiting event to the chat, so a worker blocked for hours no longer wakes its parent every few minutes. A worker waiting on a model the workspace does not allow tells its parent that, and that switching the worker's model ends the wait, instead of describing a busy pool that resumes by itself. If a reset becomes unknown a second time in the same wait, the parent is now told again instead of the notice being dropped as a duplicate. A person's waiting notification keeps the reset it shows while that time is still ahead, even when a check briefly finds no reset, so it no longer changes back and forth.
