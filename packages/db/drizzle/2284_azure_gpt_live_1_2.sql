-- deployment-mode: rolling
-- contract-step: The model check is a strict superset; the previous release never writes the new id.
-- GPT-Live 1.2 on the deployment's own Azure resource: one new live-voice model id.

ALTER TABLE session_realtime_modes
  DROP CONSTRAINT session_realtime_modes_model_check,
  ADD CONSTRAINT session_realtime_modes_model_check CHECK (
    model IN (
      'opengeni-azure/gpt-live-1',
      'opengeni-azure/gpt-live-1.2',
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
