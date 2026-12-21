---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

The API integration preview now warns when the selected sign-in lacks a scope the API requires, naming the missing scopes. Install already refused such a Connection; the setup dialog now says why before the person picks tools, and that an admin may need to add the scopes to the sign-in app.
