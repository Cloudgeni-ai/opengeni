---
"@opengeni/worker-bundle": patch
"@opengeni/config": patch
---

Meeting speakers are told apart more reliably, especially in long meetings in one room. Our own diarizer now clusters voices with VBx and a PLDA, the method pyannote community-1 uses, on WeSpeaker ResNet34-LM vectors, so it settles how many people spoke per recording instead of cutting at one fixed distance.

- On real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.8 to 9.9 percent on average, and on a four-hour meeting in one room from 23.7 to 11.3 percent (four speakers found for two people before, two now).
- Voice vectors for recognising people in later recordings still come from 3D-Speaker CAM++, so existing voiceprints keep matching.
- The speaker models artifact gains the ResNet34-LM model, its PLDA and their CC-BY-4.0 licenses, with a new pinned digest. Speaker detection takes about 7 CPU minutes per hour of audio instead of 3.
- Without the new files in the models directory, the executable clusters as before.
