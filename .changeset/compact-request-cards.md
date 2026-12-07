---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

Question and secret cards in a chat are compact, so the conversation stays visible.

- A question's prompt and the agent's help text are one paragraph cut to two lines, with a quiet "more" to read the rest.
- A secret card names the site in the line under the prompt (beside "Question 1 of 2"), shows the format hint as the input's placeholder, and shows a field label like `access_key_id` as "Access key ID", or hides it when it only repeats the heading.
- Save to is one segmented control (Only me, This chat, Workspace) with one quiet line under it: "Suggested" when it is the agent's choice, who can use it, and the vault the agent named. Which target is preselected is unchanged. "Whole workspace" now reads "Workspace" on the web and native cards alike.
- The Save to radio inputs and their `data-secret-save-to-option` attribute, and the separate looks-like and vault hint elements, are gone; select the segmented control's `radio` items and `[data-secret-save-to-description]` instead.
- Tighter spacing on question cards; Skip, Back and Next stay on one row on phones, and narrow cards drop the question icon.
- `ClampedText` takes `inline` and `DecisionActions` takes `inline` for these layouts.
