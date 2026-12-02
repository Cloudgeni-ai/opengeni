---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Secret ask cards now always say when the answer will be saved somewhere other than where the agent asked. When the person picks another Save to target, the web and native cards show "The agent suggested Only me. This will be saved to this workspace instead." (new message key `humanInputModel.agentSuggestedSaveTo`, web override `secretSaveToChanged`, native `saveToChanged`). The "You can't save to …" note now also shows when only one target is allowed (it was silent there on both cards, and missing entirely on native) and names the target the person actually picked. New `secretSaveToChange` and `secretSaveToChangeText` in `@opengeni/react/timeline-model` give both cards the same rule and wording.
