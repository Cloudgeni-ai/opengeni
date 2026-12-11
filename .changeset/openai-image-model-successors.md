---
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
---

Image generation uses newer OpenAI image models. The Vercel AI Gateway image route defaults to `openai/gpt-image-2.6-sunburst` at the same Opengeni credit price as `openai/gpt-image-2`, which stays priced for deployments that set `OPENGENI_IMAGE_GENERATION_MODEL` to it. The native hosted `image_generation` tool on direct OpenAI uses `gpt-image-2.5-sunburst`, the newest model the Responses API image tool accepts. An image tool call retried on a worker with a different image model at the same price no longer fails: before the provider is called it switches to that model, and afterwards the reserved operation is recovered without a second provider call. A switch to a model with a different price or credit usage model is still refused.
