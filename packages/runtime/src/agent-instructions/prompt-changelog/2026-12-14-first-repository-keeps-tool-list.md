# A chat's first repository mid-chat keeps the tool list

A chat whose first repository arrived after its first request (picked, named in
a message, or attached by the agent) added `repository_skill_read` to that
request's tools. Tools come first in every provider's cached prefix, so that
request reused almost none of it (10.7% of its bytes in the review's
measurement).

Now a chat whose prompt epoch (docs/prompt-epochs.md) began without the tool
keeps it behind the turn's tool search (found by name or capability); with no
search that turn it is left out. The repository Skill index then ends with one
sentence saying how to read the skills. Chats whose epoch already has the
tool, including chats created with a repository, keep it listed and get no
extra sentence. A compaction keeps the choice, so the tools stay byte-identical
across it; only a new chat or a model switch, whose first request renders its
tools afresh anyway, lists it. In a configured agent's chat with nothing
deferred, the GitHub API tools that come with the first repository still change
the tool list once, as before.

Measured by the review's harness across five generic and native-route
scenarios: the first mid-chat repository's request now reuses 92.8–95.9% of
its bytes, against 0% before.

Size: no system prompt or tool text changes. The index sentence, sent once as
part of the appended index item and only in chats whose epoch lacks the tool,
is 116 bytes on generic routes ("repository_skill_read is not in this chat's
tool list: load it with tool_search, then call it through tool_invoke."), 88
bytes on native search routes ("... load it with tool_search first."), and 110
bytes with no search ("repository_skill_read is not available in this chat:
read each skill's SKILL.md at its path with file tools."). This replaces an
earlier draft of this change that listed the tool in every request of every new
sandbox chat, about 794 bytes on each request including chats that never get a
repository; that draft never shipped.
