# Knowledge search cards show whole passages

The model-only `knowledge_search` cards used to show the first 200 code points
of the best matching passage on every card. On the synthetic retrieval eval the
right entry was returned for most questions, but its card showed at least half
of the expected passage for only 27% (keyword) and 35% (hybrid) of them. The
first cards of a response now show the whole passage within a 2,400-code-point
budget, and a shortened snippet carries `truncated: true`.

Both `knowledge_search` tool descriptions (first-party `opengeni` and `docs`)
gain one sentence: +61 bytes, +12 o200k tokens each. A search result the model
reads grows with the passages it shows: on that eval the median copy of a
five-result page went from 1,127 to 1,577 tokens in keyword mode and from 540
to 929 in hybrid mode. Results already stored in a session are not reprojected,
so no earlier request changes. No system prompt sentence changes.
