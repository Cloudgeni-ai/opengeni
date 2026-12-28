---
"@opengeni/config": minor
"@opengeni/runtime": minor
---

Startup now requires `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` (Azure OpenAI resource names, or `*` for every resource) when organizations may connect Azure OpenAI as the deployment's own identity and the deployment isn't in local access mode. Before, a missing list silently allowed every resource the identity can reach. While the deployment signs in with the host's Azure managed identity, a Docker sandbox that can reach the host's instance metadata service is refused, with the firewall rule to add.
