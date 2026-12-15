---
"@opengeni/api-router": patch
"@opengeni/contracts": patch
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/sdk": patch
"@opengeni/worker-bundle": patch
---

When an agent is refused for a missing card (opening a browser or a computer on the Free plan), the chat now shows Add a card at that step right away, and still shows it when the chat is opened again later: the refusal is recorded as a new session event, `sandbox.card_required`. Back from adding the card it is verified without another step, and the chat it was added from continues by itself. A chat embedded in another product opens the card page in the person's browser instead, which confirms the card on the Billing page; the embedded chat says so up front, watches for the card, and is continued with a message once the card is added. The agent is told to point to that prompt instead of starting card setup itself or sending the person to payment settings.

Verifying a card for the Free plan now works from a chat and from Billing. An agent acting as the organization's owner can start card verification and hand over the Stripe page; before, its call was refused with "Only the organization owner can add its card" even for the owner. Billing shows Verify your card while the organization still needs one, since a card saved under Payment details does not count.
