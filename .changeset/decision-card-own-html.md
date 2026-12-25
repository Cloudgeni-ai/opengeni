---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/core": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
"@opengeni/api-router": patch
"@opengeni/observability": patch
"@opengeni/runtime": patch
---

An agent can draw the middle of a decision card in its own HTML (`html`), for example to let the person pick several of many or set an amount. What its named controls say goes along with their answer, as values (`fields`) and in words (`fieldsSaid`), and the person reads it before they send. The system still draws the question, the buttons and everything else around it. In the phone app it needs `react-native-webview`: give `renderDecisionCardHtml` from `@opengeni/react-native/decision-cards/html` to the deck as `renderHtml`; without it the card says the same in words. Nothing the page does can answer the card: only the person can, with what the system draws around it. Decision cards are still off by default.
