---
"@opengeni/config": patch
"@opengeni/core": patch
"@opengeni/runtime": patch
---

Retire ten runtime settings whose feature is fully rolled out or whose code is gone. Default behaviour does not change. A deployment that still sets one keeps booting: the value is ignored and a one-time warning asks the operator to remove it.

- Always on now: `OPENGENI_AGENT_OP_STREAM_ENABLED` (Connected Machine exec already required op-stream), `OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED` (still offered only when object storage and ffmpeg are available), `OPENGENI_WORK_DISCOVERY_ENABLED`, `OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED` and `OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED`.
- Read by nothing: `OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS`, `OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED` and `OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL`.

The matching `Settings` fields are gone from `@opengeni/config`, and `createComputeAgentPlane` and `installComputeAgentPlane` in `@opengeni/core` no longer take `settings`.
