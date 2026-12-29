---
"@opengeni/react": minor
"@opengeni/react-native": minor
---

A host application can keep the names of transcription models and their providers from the people who use its meetings: pass `showTranscriptionModels={false}` to `MeetingDetailPage`, `MeetingsListPage`, `MeetingDefaultsView` and `RecorderPanel`, or to `useMeetingView` and `MeetingsList` on the phone. Transcript versions then show their date and language, Transcribe again uses the default model without asking, and errors say what to do without naming a model or provider. The default is unchanged.
