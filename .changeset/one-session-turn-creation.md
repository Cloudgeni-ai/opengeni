---
"@opengeni/db": patch
---

Every session turn is now created through one function, `insertSessionTurn`, which takes the turn's origin (source, surface, billing origin) and its accepted authority (initiator, causal human, delegations, provider snapshots, subscription authority) as required inputs. The five hand-written inserts are gone, and tests build turns through the same function via `@opengeni/db/session-turn-fixtures`; the test-only `enqueueSessionTurn` export is removed. A turn that can still run always carries its subscription authority: the new `session_turns_live_subscription_authority_check` constraint refuses a NULL on any queued, running, recovering, waiting or requires-action turn, added `NOT VALID` and validated in a separate migration. A fill trigger gives the empty value to the two rare NULL writes the previous release can still make during a rolling deploy.
