## Audio Generation

Text-to-speech, music generation, and audio transcription.

| Endpoint | Description |
|----------|-------------|
| `GET /audio/{text}` | Simple URL-based TTS or music generation |
| `POST /v1/audio/speech` | OpenAI-compatible TTS |
| `POST /v1/audio/transcriptions` | Speech-to-text transcription |
| `POST /alpha/audio/stem-separation` | Split uploaded audio into stems; returns a ZIP of MP3s (alpha) |

**Audio models:** {{AUDIO_MODELS}}

**Available voices:** {{ELEVENLABS_VOICES}}

Each model's `voices` field in [`GET /audio/models`](https://gen.pollinations.ai/audio/models) lists the voices it accepts. For example, `openai/tts-1` accepts `alloy`, `echo`, `fable`, `onyx`, `nova`, and `shimmer`.
