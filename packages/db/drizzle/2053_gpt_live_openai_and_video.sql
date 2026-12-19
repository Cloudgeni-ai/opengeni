-- deployment-mode: rolling
-- contract-step: The model check is a strict superset; the previous release never writes the new ids.
-- GPT-Live on the OpenAI API: four new live-voice model ids (the
-- deployment's key and the workspace's own key, gpt-live-1.2 and 1.1).
-- Video billing: when the server first heard the caller share live video,
-- and when it heard them stop, as a nullable jsonb list on the realtime mode.
-- The previous release neither reads nor writes it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_realtime_modes
  DROP CONSTRAINT session_realtime_modes_model_check,
  ADD CONSTRAINT session_realtime_modes_model_check CHECK (
    model IN (
      'opengeni-azure/gpt-live-1',
      'gpt-live-1-boulder-alpha',
      'opengeni-openai/gpt-live-1.2',
      'opengeni-openai/gpt-live-1.1',
      'workspace-openai/gpt-live-1.2',
      'workspace-openai/gpt-live-1.1',
      'supergrok/grok-voice-think-fast-2.0',
      'opengeni-gateway/openai/gpt-realtime-2.1',
      'opengeni-gateway/openai/gpt-realtime-mini',
      'opengeni-gateway/xai/grok-voice-think-fast-2.0',
      'workspace-gateway/openai/gpt-realtime-2.1',
      'workspace-gateway/openai/gpt-realtime-mini',
      'workspace-gateway/xai/grok-voice-think-fast-2.0',
      'workspace-elevenlabs/eleven_realtime_v1_max',
      'workspace-elevenlabs/eleven_realtime_v1_mini'
    )
  ) NOT VALID;

ALTER TABLE session_realtime_modes
  ADD COLUMN IF NOT EXISTS video_intervals jsonb;
COMMENT ON COLUMN session_realtime_modes.video_intervals IS
  'Server times the owner''s heartbeats first reported live video on and off, as [{"from":iso,"to":iso|null}], at most 64. Billing prices every started minute that overlaps one at the video rate. Null when no video was shared.';
