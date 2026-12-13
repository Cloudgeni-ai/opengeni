---
"@opengeni/react": patch
---

On phones, a child chat's way back to its parent is now a 44×44 back icon at the start of the title row, named "Back to <parent>", instead of the small breadcrumb line above the title. The header keeps the height of any other chat. Other parts that can leave the row, such as a Site link, move into "…" first. When the row still has no room for the icon beside a readable title (an agent chat on a narrow phone, or a phone at 200% zoom), "Back to <parent>" becomes the first item in "…". Below 13rem, a subscription chat's panel button also moves into "…", so "…" stays on screen beside the account control. Desktop, tablets and split panes are unchanged. `SessionAncestryBreadcrumb` takes a new `hideOnPhones` prop; the chat header sets it, and other uses still show the line on phones.
