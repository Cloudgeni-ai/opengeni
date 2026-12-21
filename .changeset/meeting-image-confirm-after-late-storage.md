---
"@opengeni/api-router": patch
"@opengeni/sdk": patch
---

A meeting image is no longer lost when storage acknowledges its upload before it can read it back. Replicated object storage with relaxed read consistency can answer "not found" for an object written a moment earlier; confirming such an image failed with 409 `image_not_uploaded` and the app showed "Couldn't add the image". The confirm route now looks again for about two seconds while the object is missing (a stored object of the wrong size is still refused at once), which also covers older apps, and `addRecordingImage` confirms again after half a second and, uploading the bytes once more, after another 1.5 seconds before giving up.
