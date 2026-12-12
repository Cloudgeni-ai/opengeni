# Report material gaps in the final answer

The old reminder to mention remaining blockers missed cases where a substitute
appeared to work. Passing tests against a mock, for example, does not establish
that the real integration works. Both composers now ask the agent to compare
the result and evidence with the request and explain any consequential gap in
the final answer, even if a progress update already covered it. A retry that
worked without changing the result does not need a recap.

The shared paragraph adds 293 bytes to the legacy operational contract, even
with a custom persona. The modular prompt grows by 268 bytes because the new
rule replaces the narrower blocker clause. The legacy default persona stays
unchanged so deployments using that template still resolve the same identity.
Existing prompt epochs retain their original bytes.

```diff
- Answer questions directly and briefly; after making changes, say what changed, how you checked it, and anything still blocked.
+ Answer questions directly and briefly.
+ After making changes, say what changed and how you checked it.
```
