# A lapsed account and a vanished approved call say what happened

An account whose sign-in had already lapsed when a turn started appeared in tool
search only as `{"server":"account-2b27…","reason":"could not connect (Error)"}`
when its connector runs inside Opengeni (Gmail, Calendar, Drive, Slack and
others). The agent could not tell the person which account it was or what to do.
The entry now has the cause remote connectors already had, and every account's
entry starts with its connector and, when there are several, the account:

`Gmail · <account>: could not connect: its sign-in expired or could not be renewed; the person can sign in to it again.`

An approved call whose tool was gone when the person answered returned
`Open suffix cannot invoke missing tool <tool>`. It now returns:

`This call was not run, so nothing was sent or changed. <tool> is no longer available: its connector or account changed, or could not be used, while the call waited for the person's answer. To still do it, find the tool again and make a new call; the approval does not carry over.`

A call its server had paused with a question may already have done something, so
it says instead that it could not continue and to check what it did.

Both are tool results that exist only when something failed: about 100 bytes more
for an entry with one account and 230 for the call. Results already stored replay as they were,
and no tool definition or system prompt sentence changes, so no cached prefix is
affected.
