---
"@opengeni/config": patch
"@opengeni/runtime": patch
---

Image generation uses newer OpenAI image models. The Vercel AI Gateway image route defaults to `openai/gpt-image-2.6-sunburst` at the same Opengeni credit price as `openai/gpt-image-2`, which stays priced for deployments that set `OPENGENI_IMAGE_GENERATION_MODEL` to it. The native hosted `image_generation` tool on direct OpenAI uses `gpt-image-2.5-sunburst`, the newest model the Responses API image tool accepts.
