# Tool search reaches the account it names

Ranking reads a tool's own words, so the same tool of two accounts of one
connector always tied, and the first account won whichever one the search
named: `gmail send message jane` loaded another account's `send_message` and
listed Jane's as a candidate. When a search names some of a connector's several
accounts, by address or by a word only they have, their copies now rank first
and load. A search that names no account, or only another address such as a
recipient, ranks as before.

For the same reason no tool of a connector with several accounts ever matched
strongly, and a search that wrote the connector's name was told `Not connected
yet: Gmail (...)` beside the tools of its connected accounts, with the advice to
show a Connect card. An integration with a connected account in the turn is no
longer named there.

Both change only new search results, and none gets longer. Results already
stored replay as they were, and no tool definition or system prompt sentence
changes, so no cached prefix is affected.
