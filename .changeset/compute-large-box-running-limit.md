---
"@opengeni/config": patch
"@opengeni/db": patch
---

A large compute box now counts as its factor (2 for twice the memory) in an organization's running-box limit where the large size is offered, so waking sleeping large boxes cannot take an organization past its plan's limit. The large cap still limits only how many new large boxes an organization starts; wakes are bounded by the running-box limit. Going over behaves as that limit always has: a turn waits, other holders are refused, and a new large box that would pass it is made standard. Organizations with only standard boxes, and deployments without the large size, are unchanged.
