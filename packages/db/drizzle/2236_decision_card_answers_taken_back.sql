-- deployment-mode: rolling
-- An answer an agent gave for a person can be taken back by them
-- (docs/decision-cards.md). The answer stays on the card, marked with when, so
-- no agent takes it for theirs again.
--
-- Rolling: a nullable column without a default, which the previous release
-- neither reads nor writes.

ALTER TABLE decision_card_answers ADD COLUMN taken_back_at timestamptz;

COMMENT ON COLUMN decision_card_answers.taken_back_at IS 'When the person took back an answer an agent gave for them; NULL otherwise.';
