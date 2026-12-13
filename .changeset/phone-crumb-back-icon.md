---
"@opengeni/react": patch
---

On phones, a child chat's way back to its parent is now a 44×44 back icon at the start of the title row, named "Back to <parent>", instead of the small breadcrumb line above the title. The header keeps the height of any other chat. If the header is too narrow to fit the icon beside a readable title (for example a 320px phone at 200% zoom), the breadcrumb line comes back. Desktop, tablets and split panes are unchanged.
