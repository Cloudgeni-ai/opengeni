-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: decision cards are off in every workspace by default and were added by 2143, so these updates touch a few rows per deployment
-- online-safety-exception: constraint-validation: both tables hold a few rows per deployment, since decision cards are off by default, so each check scans next to nothing
-- online-safety-exception: table-rewrite: now() is stable, so PostgreSQL stores its one value as the column's default and rewrites no row
-- A person's stack of decision cards is ordered by one number per card
-- (docs/decision-cards.md): its priority from 5 to 1, then the nearest
-- deadline, then the oldest card. Until now agents placed cards next to each
-- other, by a sort key that meant nothing by itself.
--
-- 1. decision_cards.priority: what the agent gave the card. priority_reasons:
--    by person, why another agent changed it in their stack, and which chat did.
-- 2. decision_card_places: what the card has in this person's stack, whether
--    they chose it themselves (then the agent's no longer counts), and the
--    card's own deadline and age, so the order is known without its text.
--
-- The previous release keeps writing `place`, which nothing reads any more; its
-- default lets this release leave it out. A later migration drops it, together
-- with the keeper columns, once no release writes them.

ALTER TABLE decision_cards
  ADD COLUMN priority smallint NOT NULL DEFAULT 2,
  ADD COLUMN priority_reasons jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT decision_cards_priority_check CHECK (priority BETWEEN 1 AND 5) NOT VALID,
  ADD CONSTRAINT decision_cards_priority_reasons_check
    CHECK (jsonb_typeof(priority_reasons) = 'object') NOT VALID;
ALTER TABLE decision_cards VALIDATE CONSTRAINT decision_cards_priority_check;
ALTER TABLE decision_cards VALIDATE CONSTRAINT decision_cards_priority_reasons_check;

ALTER TABLE decision_card_places
  ADD COLUMN priority smallint NOT NULL DEFAULT 2,
  ADD COLUMN priority_by_person boolean NOT NULL DEFAULT false,
  ADD COLUMN decide_by timestamptz,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ALTER COLUMN place SET DEFAULT 0,
  ADD CONSTRAINT decision_card_places_priority_check CHECK (priority BETWEEN 1 AND 5) NOT VALID;
ALTER TABLE decision_card_places VALIDATE CONSTRAINT decision_card_places_priority_check;

COMMENT ON COLUMN decision_cards.priority IS 'What waiting costs the person, from 5 (now) to 1 (good to know), as the agent gave it.';
COMMENT ON COLUMN decision_cards.priority_reasons IS 'By person: { agentSessionId, because } while another chat''s agent has changed the priority in their stack.';
COMMENT ON COLUMN decision_card_places.priority IS 'The card''s priority in this person''s stack: theirs when priority_by_person, otherwise an agent''s.';
COMMENT ON COLUMN decision_card_places.place IS 'No longer read since 2231; the order is priority, deadline, then age.';

-- The migration principal sees no rows under FORCE ROW LEVEL SECURITY; it is
-- restored before commit.
ALTER TABLE decision_cards NO FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_places NO FORCE ROW LEVEL SECURITY;
UPDATE decision_cards SET priority = 1 WHERE kind = 'fyi';
UPDATE decision_card_places place
SET priority = card.priority, decide_by = card.decide_by, created_at = card.created_at
FROM decision_cards card
WHERE card.workspace_id = place.workspace_id AND card.id = place.card_id;
ALTER TABLE decision_cards FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_places FORCE ROW LEVEL SECURITY;
