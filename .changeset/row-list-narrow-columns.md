---
"@opengeni/react": patch
---

Lists with several columns stay readable on narrow screens: just past the width where columns appear, the name keeps at least 10rem and the other columns shrink to as little as half their width (never below 56px, so short amounts stay whole), truncating longer values. A column's `width` is now its preferred maximum. Before, the name shrank to nothing, so the console's Workspaces table showed a workspace name one letter per line at 1050px and lost it entirely, with a sideways scroll, at 960px.
