---
---

Opengeni compute's host group can now shrink down to one host. With the new `compute-control serve --scale-shrink-to-target` switch (chart: `computeControl.scaling.shrinkToTarget: true`), the leader shrinks the group as soon as the hosts left once one has drained would keep the spare the other `--scale-*` flags ask for, with room for one more of the largest sandboxes. Without it, the group shrinks only with a whole host's worth spare beyond that, which a group of two hosts never has, so it never went below two. The state a shrink leaves never makes the group grow again at once. Growing, the drain (only idle sandboxes, each put to sleep in the store) and removal (only once the host owns nothing) are unchanged. Off by default: existing installs behave exactly as before.
