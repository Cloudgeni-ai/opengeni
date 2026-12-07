---
"@opengeni/worker-bundle": patch
---

Meeting speakers are told apart a little better again. The VBx clustering now scales voice vectors the way its PLDA was trained, and with that its setting was tuned again. On the same real meetings, words given to the wrong speaker now average 8.7 percent (12.8 before VBx), and in-room meetings with four people find three or four of them. The voice vector that recognises a person later now always uses at most two minutes of their speech, even when they talk alone for longer.
