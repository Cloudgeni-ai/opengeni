---
"@opengeni/contracts": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

When a generated image can't be copied into the sandbox, the agent is now told so and how to download it, instead of only getting a path where the file isn't. The image's receipt then has a `notice`, and the chat leaves out the path.
