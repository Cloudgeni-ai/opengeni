---
"@opengeni/react": patch
---

The "Your computer" card in a computer's browser now leads through getting the desktop app one step at a time: a first line says why the app is needed, then "Step 1 of 3" shows only the download, step 2 says where the downloaded file is and what to press on Windows, macOS or Linux (with an "It's installed" button), and step 3 opens this chat in the app and says what to answer there. Each step has Back, and "Copy a note for a colleague" copies the download link with a short request. The new `stepKey` prop keeps the step through a reload; the conversation passes the request's id.
