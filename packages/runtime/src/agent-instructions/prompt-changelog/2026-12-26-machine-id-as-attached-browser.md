# A machine's ID given as an attached browser's says so

When `browser_open` gets a connected machine's ID as the `deviceId` of an attached browser, its
error says what is wrong and what to use instead. No system prompt text and no tool description
changes.

- Before: "Attached browser not found"
- Now: "This deviceId is the connected machine "Laptop", not an attached browser. Attached browsers
  you can use: "Chrome" (Work) on "Laptop", deviceId <id>."
- With no browser connected, after the first sentence: "No attached browser you can use is connected
  right now. Leave out deviceId to show the person how to connect one."

The old error didn't tell a wrong kind of ID from one that is gone, so agents tried it again. That
machine's own browsers are named first. An API error message ends after 512 bytes, so long names are
shortened and only the browsers that fit whole are named, followed by "and N more". Any ID that
isn't a machine the caller can use still gets the old error.

Size, only when this error happens: from 4 to 58 tokens with one browser and 39 with none in
o200k_base, and from 7 to 82 and 56 for Claude Opus 5.6.
