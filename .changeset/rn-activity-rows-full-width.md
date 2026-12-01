---
"@opengeni/react-native": patch
---

Activity rows at accessibility text sizes: the chevron and icon take a line of their own, so the title, preview and status chip get the full row width and break between words instead of mid-word in a narrow column. The status chip uses the regular font there and stays within the row. A failed or interrupted row with no chip, and a failed or interrupted agent row, now show the localized status words instead of English text. The default text size is unchanged.
