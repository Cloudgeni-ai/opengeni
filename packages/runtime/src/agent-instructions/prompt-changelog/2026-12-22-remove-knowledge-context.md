# Workspace and Knowledge discovery hints removed

Reverses `2026-12-19-knowledge-context.md`: the worker no longer writes the
developer item with repository and Skill counts, source names and Knowledge
entry pointers. The keyword query took the longest words of a message, so
everyday requests matched unrelated entries, and each match was followed by a
second item withdrawing it. Agents still search Knowledge themselves.

A new turn adds 0 tokens for hints. Items already stored in a session stay
where they are, so no earlier request changes; compaction still carries the
latest one and forks still leave them out. No system prompt sentence or tool
definition changes.
