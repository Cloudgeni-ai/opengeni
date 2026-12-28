# A refused worker's notice says what to do

When Claude refuses a worker's request, the notice to the agent that started the worker has a
new summary line. No system prompt text and no tool description changes.

- Before: "Child session failed; inspect the durable child timeline."
- Now: "Claude refused this worker's request. Its finished work is still in its chat. Another
  try there is often refused too: narrow the task, or give what remains to a new worker."

Claude judges the whole conversation, and the refused request stays in it, so sending the
worker another message often ends in the same refusal. The old line didn't say so. The new one
also says where the finished work is, so that it isn't done again. Every other failure keeps
the old line, and so do notices that were already written.

Size: from 10 to 37 tokens in o200k_base, and from 17 to 50 for Claude Opus 5.6.
