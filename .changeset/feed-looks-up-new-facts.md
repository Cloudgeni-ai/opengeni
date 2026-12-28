---
"@opengeni/db": patch
---

When something new has happened in a workspace, automations and other event triggers now look up only the new facts among the source's stored events. Before, Postgres read every stored event of the installation each time, because row security kept the lookup from using its index. Which events are delivered, and in what order, is unchanged.
