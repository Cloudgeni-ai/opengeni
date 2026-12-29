-- deployment-mode: rolling
-- A person can change the draft on a decision card before they say yes to it
-- (docs/decision-cards.md). Their version stands with their answer, beside the
-- agent's own on the card.
--
-- Rolling: one nullable column without a default, which the previous release
-- neither reads nor writes.

SET LOCAL lock_timeout = '5s';

ALTER TABLE decision_card_answers
  ADD COLUMN draft jsonb;

COMMENT ON COLUMN decision_card_answers.draft IS 'The version of the card''s draft the person answered with (to, subject, text), when they changed it; NULL otherwise.';
