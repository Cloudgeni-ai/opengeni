---
---

The Azure Terraform module accepts an optional `private_networking` object: a created or existing virtual network, AKS nodes in it, a private AKS API server, and private endpoints with private DNS zones for managed PostgreSQL, the storage account, Key Vault, and the registry, each with an option to disable its public endpoint. Off by default; unset keeps the previous behaviour and plans no change.
