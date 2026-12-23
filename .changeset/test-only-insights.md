---
"@opengeni/db": minor
---

Removes Insights and machine reads that nothing in the product called any more: `aggregateModelContextContributions`, `listRecentModelCalls`, `aggregateModelCallFactsByHour`, `aggregateModelCallFactsByDay`, `aggregateRootSessionDrivers`, `aggregateModelCallFacts`, `aggregateScheduleFacts`, `sumUsageQuantityByHour`, `sumUsageQuantityByDay`, `sumUsageQuantityInRange`, `sumUsageQuantitySinceForInsights`, `aggregateWarmSecondsByGroup`, `listModelCallFacets`, `isManagedWorkspace`, `upsertMachineMetricsLatest`, `insertMachineMetricsSeries` and `readMachineMetricsLatest`. The Insights page reads `readWorkspaceInsightsModelBundle` and `readWorkspaceInsightsUsageBundle` instead.
