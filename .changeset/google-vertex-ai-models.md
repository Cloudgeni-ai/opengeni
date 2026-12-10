---
"@opengeni/contracts": minor
"@opengeni/network": minor
"@opengeni/core": minor
"@opengeni/config": minor
"@opengeni/runtime": minor
"@opengeni/react": minor
---

Google Vertex AI can be connected under Models, for a workspace or the whole organization, so Gemini usage is billed to a Google Cloud project and draws on its credits. Connect provider has a Google Vertex AI step that takes a service account key file, the project and the region. It is saved as an OpenAI-compatible endpoint at the project's Vertex AI address; the key file is stored encrypted and never sent anywhere, Opengeni exchanges it with Google for short-lived access tokens and signs each request with one. A key file is accepted only for a Vertex AI address, and a Vertex AI address only with a key file. Gemini models on Vertex AI accept images, are recorded with implicit prompt caching, and start with the low, medium and high reasoning levels (medium by default). Output token counts now include thinking tokens for Chat Completions servers that report them outside the completion count, as Vertex AI does.
