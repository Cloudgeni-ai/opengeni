---
"@opengeni/worker-bundle": patch
"@opengeni/config": patch
"@opengeni/core": patch
---

Meeting speakers are told apart more reliably. Our own diarizer now uses NVIDIA's Nemotron 3 Diarization, a Streaming Sortformer that remembers every voice across the whole recording, instead of pyannote segmentation with VBx clustering, so there is no separate step guessing how many people spoke.

- On 17 tracks of 12 real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.1 to 9.3 percent on average; an eight-minute meeting of four people in one room went from 50.5 to 31.7 percent.
- The model goes through a meeting while it is recorded and keeps its small state beside the audio, so after stop only the last minutes are left. A track scanned in parts gets exactly the same speakers as one scanned at once.
- Voice vectors still come from 3D-Speaker CAM++, so existing voiceprints keep matching. The same vectors join speakers the model split, and honour a given number or maximum of speakers.
- Speaker detection takes about 4.2 CPU minutes per hour of audio instead of 7. Its memory is about 650 MB plus 2 MB per minute of audio (audio is now held as 16-bit floats).
- The speaker models artifact has a new pinned digest: it gains the Sortformer model (OpenMDW-1.1) and loses the segmentation, ResNet34-LM and PLDA files, 794 MB in all. The chart's speaker models cache grows from 1 GiB to 2 GiB to hold two copies; raise it too if you override `worker.control.speakerModelsCache.sizeLimit`.
- `RecordingDiarizer` no longer takes `callAudio`.
