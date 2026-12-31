---
"@opengeni/react": patch
---

Buttons, menu items and similar controls no longer crash the page when something outside the app, such as a page translator, has replaced their text and their icon then changes. Text beside other content in these controls is now in its own `<span>`.
