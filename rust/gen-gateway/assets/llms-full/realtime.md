## Realtime

OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.

| Endpoint | Description |
|----------|-------------|
| `GET /realtime` | Pollinations Realtime session (`model=${DEFAULT_REALTIME_MODEL}`) |
| `GET /v1/realtime` | WebSocket Realtime session (`model=${DEFAULT_REALTIME_MODEL}`) |

Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.

The handshake checks the account balance and key budget. For token-priced models, the estimate uses the model’s seven-day median price for successful billed sessions when available, plus any applicable app markup. A budgeted key reserves the estimate until the session closes. Only actual usage is charged.

Selecting `elevenlabs/scribe-v2-realtime`, `elevenlabs/scribe-v3-live`, or `google/gemini-3.5-transcribe-live` opens a transcription session automatically.

With `google/gemini-3.5-transcribe-live`, append mono PCM16 audio (24 kHz by default, or configure 16 kHz before streaming) and commit each utterance. The default language is en-US. Set `session.audio.input.transcription.languages` before the first append for other languages. Read interim transcription deltas and use the completed transcript as authoritative. Wait for the completed or failed event before starting the next utterance. Disconnecting after audio reaches the provider finalizes the pending utterance and settles reported usage. Only manual turn detection is supported.

With `google/gemini-3.8-live`, send text, base64 JPEG frames, or mono 24 kHz PCM16 audio. Responses stream audio and a transcript. Manual audio turns use `input_audio_buffer.commit` followed by `response.create`. Only manual turn detection is supported. Configure instructions and function tools with `session.update` before the first `response.create`. Later changes return a client error and the socket stays open. Send `response.cancel` to interrupt generation. Cancelling before input reaches Vertex incurs no charge for that turn. After dispatch, the response includes usage incurred through the interruption. A response that finished first reports completion. Output arriving after cancellation is suppressed, so the client may receive only part of a completed response. Continue on the same socket. A text or camera turn immediately following an interruption includes 20 ms of silence in the provider input.

Events sent and received over both routes use the OpenAI Realtime protocol. See OpenAI's [Realtime conversations guide](https://developers.openai.com/api/docs/guides/realtime-conversations).

```js
import WebSocket from "ws";

const ws = new WebSocket(
    "wss://gen.pollinations.ai/v1/realtime?model=openai/gpt-realtime-2.1",
    { headers: { Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}` } },
);

ws.on("open", () => ws.send(JSON.stringify({
    type: "session.update",
    session: { type: "realtime", instructions: "Be concise." },
})));
ws.on("message", (m) => console.log(JSON.parse(m.toString())));
```

**Browser audio:** play the model's audio through an `<audio>` element (e.g. a Web Audio `MediaStreamDestination` set as the element's `srcObject`), not straight to the Web Audio output. The browser only uses audio-element output as the echo-cancellation reference, so without it the mic re-captures the model's voice and it starts replying to itself.

**Realtime models:** ${REALTIME_MODELS}