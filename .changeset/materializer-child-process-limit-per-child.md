---
"@opengeni/worker-bundle": patch
---

The artifact materializer's codec children no longer fail or hang at start-up on hosts with many CPUs or when several start at once. Their process limit used to count every task of the materializer's user, including the materializer's own threads and the other children, and Bun sizes its thread pools from the CPU count. The limit is now set inside each child's own user namespace, so it counts only that child's tasks, and the child's thread pools are pinned so it needs the same few tasks on any host. `OPENGENI_ARTIFACT_MATERIALIZER_PROCESSES` keeps its default of 64 and now has a minimum of 20. The image build and CI start the child at least 4 at a time, and CI also checks that its task count does not grow with the CPU count.
