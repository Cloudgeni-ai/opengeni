---
"@opengeni/react": patch
---

On touch screens, the chat header's visibility icon, agent chip, subscription account control and Site link are now 44px each way in their own box, not 24px with a wider tap area around it. The account control passes the workbench touch-target check on phones again. The boxes are square on touch so their corners take a tap too, and in a child chat the breadcrumb line above the title takes a tap only on its links and menu button, so the rest of each control's box is the control's. On phones a chat started from a Site shows its Site icon in a 44px box instead of a 22px one, so its title gets 22px less room before the Site link moves into the ⋯ menu. The visible pills keep their size; a menu or tooltip opened from them now sits below the 44px box, as it does for the header's other buttons, and a keyboard focus ring on the visibility icon or agent chip outlines that box. The read-only visibility icon is now centred in its row (it sat 1px high).
