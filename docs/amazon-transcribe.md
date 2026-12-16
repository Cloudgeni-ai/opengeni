# Amazon Transcribe

A self-hosted Opengeni can transcribe meetings, dictation and the live
transcript with Amazon Transcribe in your own AWS account. It uses the pod's
AWS identity, with no stored keys, the same way [Amazon Bedrock](./amazon-bedrock.md)
does. Audio is processed in the region you choose.

It is one more provider in the speech-to-text registry (`aws-transcribe`),
next to ElevenLabs, Azure Speech and the OpenAI providers
([recordings](./recordings.md), [transcription](./transcription.md)). A
deployment that doesn't set its region is unchanged.

- **Recordings and dictation** (`aws-transcribe/transcribe`) use the
  synchronous `TranscribeAudio` API. The audio goes in the request and the
  transcript comes back in the answer, so no S3 bucket and no job polling
  are needed. One request takes up to 25 MB and an hour of audio, and longer
  tracks are sent in pieces. Words are timed, and speakers are told apart
  (up to 30) when the recording asks for it.
- **The live transcript** (`aws-transcribe/transcribe-streaming`) streams
  from the recording device straight to Transcribe's WebSocket streaming
  API, as 16 kHz PCM. The server presigns a URL that opens a stream for one
  minute and hands it to the device, so the device never holds AWS
  credentials. A stream it opened keeps running; reconnecting asks for a
  new URL.
  Partial results show as the person speaks, and final results are saved
  with the recording's times.

## Configure

| Variable | Meaning |
| --- | --- |
| `OPENGENI_AWS_TRANSCRIBE_REGION` | Turns Amazon Transcribe on, for example `eu-west-1`. Batch requests go to `transcribe.<region>.amazonaws.com` and live transcripts to `transcribestreaming.<region>.amazonaws.com:8443`. China regions are not supported. |
| `OPENGENI_AWS_TRANSCRIBE_LANGUAGE_OPTIONS` | Optional. The languages Transcribe chooses between when a recording names none, as comma-separated locales, two or more and one per language, such as `en-GB,de-DE,no-NO`. Unset means `en-US,es-US,fr-FR,de-DE,it-IT`. The live transcript streams each as a locale Transcribe streams (`nb-NO` as `no-NO`), keeps the first per language and uses the default when fewer than two remain. |

`TranscribeAudio` launched in us-east-1, us-east-2, us-west-2, ca-central-1,
eu-west-1, eu-west-2, eu-central-1, ap-south-1, ap-southeast-1,
ap-southeast-2, ap-northeast-1, ap-northeast-2 and sa-east-1, which all
stream too. Pick one of them. In another region the models are still
offered and can be pinned (for a region AWS has added since), but they
don't become the default; where `TranscribeAudio` isn't offered, recordings
fail with `not_supported` naming the region.

With one of those regions set:

- Recordings default to Amazon Transcribe, unless an Azure Speech account is
  configured or `OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT` names another
  model.
- The live transcript defaults to Amazon Transcribe streaming, unless
  `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` names another model or the
  deployment bills Opengeni credits (see [Cost](#cost)).
- Dictation can use it. `OPENGENI_VOICE_INPUT_PROVIDER_ORDER` may name
  `aws-transcribe` to place it among the dictation providers.

Recorders speak Amazon Transcribe's streaming protocol from this release
on. An app from before it gets no live transcript from Amazon Transcribe
(it says to update the app); its recordings are still transcribed.

To keep all audio in your AWS account, pin it. Workspaces then can't pick
another provider, and dictation and the live transcript don't fall back to
one:

```sh
OPENGENI_AWS_TRANSCRIBE_REGION=eu-west-1
OPENGENI_SPEECH_TO_TEXT_PINNED=aws-transcribe/transcribe
```

Boot fails when `OPENGENI_SPEECH_TO_TEXT_PINNED`,
`OPENGENI_RECORDING_TRANSCRIPTION_DEFAULT` or
`OPENGENI_RECORDING_LIVE_TRANSCRIPTION` names `aws-transcribe` without the
region.

## AWS identity and IAM

Credentials come from the AWS SDK default chain, as for Bedrock: IRSA, EKS
Pod Identity, the ECS task role, the EC2 instance role, environment
variables or a profile. See [AWS identity on EKS](./amazon-bedrock.md#aws-identity-on-eks)
for IRSA and Pod Identity. The API presigns the live transcript's URL and
the worker sends batch requests, so both use the chart's one service
account.

The pod role needs:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AmazonTranscribe",
      "Effect": "Allow",
      "Action": ["transcribe:TranscribeAudio", "transcribe:StartStreamTranscriptionWebSocket"],
      "Resource": "*"
    }
  ]
}
```

Credentials are fetched when a transcript is requested. A pod that can't
get them, or a role IAM refuses, fails that transcript with an
"unauthorized" error, and the live transcript stops saying Amazon Transcribe
refused the deployment's credentials. The error carries the AWS error's
name, never the credentials.

AWS may use content Amazon Transcribe processes to improve its services
unless your organization opts out with an AWS Organizations AI services
opt-out policy.

## Languages

`TranscribeAudio` transcribes English, Spanish, French, German, Italian,
Portuguese, Japanese, Korean and Chinese (Simplified, Traditional and
Cantonese). A recording in another language fails with `not_supported`;
pick another model for it. Without a language, Transcribe identifies it
among the configured options it takes, or among all of its languages when
fewer than two of the options are among them.

Streaming covers about a hundred locales. A language hint streams in the
hint's own locale where Transcribe has it, else the configured option in
that language, else the language's usual locale. Without a hint, Transcribe
identifies the language among the configured options. A language streaming
doesn't cover is refused when the live session is requested.

## Browsers

The console's Content Security Policy allows the region's streaming origin
(`wss://transcribestreaming.<region>.amazonaws.com:8443`) when Amazon
Transcribe is configured, so browsers can open the live transcript. A proxy
or firewall in front of the recording devices must allow it too.

## EU-only workspaces

Both endpoints are operator-declared routes, declared one by one in
`OPENGENI_SIDE_FEATURE_RESIDENCY_JSON`
([side features](./eu-only-inference.md#side-features)):
`transcription.aws-transcribe` for batch and
`transcription.aws-transcribe-streaming` for the live transcript. For
`eu-west-1`:

```json
{
  "transcription.aws-transcribe": {
    "endpoint": "https://transcribe.eu-west-1.amazonaws.com",
    "residency": {
      "geography": "eu",
      "deploymentType": "provider_default",
      "regions": ["eu-west-1"],
      "evidence": {
        "source": "operator_declaration",
        "reference": "Amazon Transcribe in our AWS account, eu-west-1",
        "verifiedAt": "2026-12-15"
      }
    }
  },
  "transcription.aws-transcribe-streaming": {
    "endpoint": "https://transcribestreaming.eu-west-1.amazonaws.com",
    "residency": {
      "geography": "eu",
      "deploymentType": "provider_default",
      "regions": ["eu-west-1"],
      "evidence": {
        "source": "operator_declaration",
        "reference": "Amazon Transcribe streaming in our AWS account, eu-west-1",
        "verifiedAt": "2026-12-15"
      }
    }
  }
}
```

Without a declaration, EU-only workspaces can't use it.

## Cost

AWS bills your account directly. At US East list prices, `TranscribeAudio`
costs $0.0070 a minute ($0.42 an hour) and streaming $0.0100 a minute ($0.60
an hour); Opengeni shows these as the models' list prices. The models have
no credit price, so a deployment that bills Opengeni credits lists them as
unavailable (`unpriced`).

## Code

| What | Where |
| --- | --- |
| Provider (batch requests, result parsing, live presigning) | `packages/core/src/recording-transcription-aws.ts` |
| Registration, defaults and routes | `packages/core/src/transcription-service/deployment.ts` |
| URL presigning (SigV4) | `packages/runtime/src/aws-sts.ts` |
| Live client (event-stream frames) | `packages/sdk/src/recording-live.ts`, `packages/sdk/src/aws-event-stream.ts` |
