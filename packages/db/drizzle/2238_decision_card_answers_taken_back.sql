-- deployment-mode: rolling
-- online-safety-exception: nonconcurrent-index: decision_card_answers only has rows where a workspace turned decision cards on, one per answered card, and the partial index starts empty.
-- An answer an agent gave for a person can be taken back by them
-- (docs/decision-cards.md). The answer stays on the card, marked with when, so
-- no agent takes it for theirs again. The turn that tells the chat is kept too:
-- removed from the queue before the agent read it, the answer counts again.
--
-- Rolling: two nullable columns without a default, which the previous release
-- neither reads nor writes, and a partial index that starts empty.

SET LOCAL lock_timeout = '5s';

ALTER TABLE decision_card_answers
  ADD COLUMN taken_back_at timestamptz,
  ADD COLUMN taken_back_turn_id uuid;

COMMENT ON COLUMN decision_card_answers.taken_back_at IS 'When the person took back an answer an agent gave for them; NULL otherwise.';
COMMENT ON COLUMN decision_card_answers.taken_back_turn_id IS 'The turn that last told the chat so. It stays when that turn was removed and the answer counts again.';

CREATE INDEX decision_card_answers_taken_back_turn_idx
  ON decision_card_answers (workspace_id, taken_back_turn_id)
  WHERE taken_back_turn_id IS NOT NULL;
