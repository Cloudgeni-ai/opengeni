---
"@opengeni/react": patch
"@opengeni/react-native": patch
---

On the phone, an opened tool step shows the pictures the tool returned, such as a screenshot or an image it read, instead of the data stored about them. Tap a picture to see it full screen. A picture that is no longer kept says so. A host that draws its own timeline passes `renderToolPictures={createToolPicturesRenderer({ client, workspaceId, sessionId })}` to `MessageTimeline`.
