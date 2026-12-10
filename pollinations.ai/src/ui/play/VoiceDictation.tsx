import type { Pollinations } from "@pollinations/sdk";
import { Button, MicIcon, Text } from "@pollinations/ui";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";

type State = "idle" | "requesting" | "recording" | "transcribing";

// Whisper is a free transcription model, so dictation works without spending
// a paid balance. One minute is plenty for a prompt and keeps uploads small.
const WHISPER_MODEL = "openai/whisper-large-v3";
const MAX_SECONDS = 60;

const MIME_TYPES = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
];

/**
 * Record a short clip in the browser and turn it into prompt text with the
 * transcription API. The recording never leaves the browser until the user
 * stops it, and nothing is stored after transcription.
 */
export function VoiceDictation({
    client,
    disabled = false,
    onTranscript,
}: {
    client: Pollinations | null;
    disabled?: boolean;
    onTranscript: (text: string) => void;
}) {
    const { t } = useI18n();
    const [available, setAvailable] = useState(false);
    const [state, setState] = useState<State>("idle");
    const [seconds, setSeconds] = useState(0);
    const [error, setError] = useState("");
    const recorder = useRef<MediaRecorder | null>(null);
    const chunks = useRef<Blob[]>([]);
    const timer = useRef<number | undefined>(undefined);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        setAvailable(
            typeof MediaRecorder !== "undefined" &&
                !!navigator.mediaDevices?.getUserMedia,
        );
        return () => {
            mounted.current = false;
            if (timer.current !== undefined)
                window.clearInterval(timer.current);
            const active = recorder.current;
            recorder.current = null;
            if (active && active.state !== "inactive") active.stop();
            for (const track of active?.stream.getTracks() ?? []) track.stop();
        };
    }, []);

    function clearTimer() {
        if (timer.current !== undefined) {
            window.clearInterval(timer.current);
            timer.current = undefined;
        }
    }

    async function finish(active: MediaRecorder) {
        clearTimer();
        for (const track of active.stream.getTracks()) track.stop();
        recorder.current = null;
        if (!client || !mounted.current) return;
        const type = active.mimeType.split(";")[0] || "audio/webm";
        const blob = new Blob(chunks.current, { type });
        chunks.current = [];
        if (!blob.size) {
            setState("idle");
            setError(t("voice.error"));
            return;
        }
        setState("transcribing");
        try {
            const result = await client.transcribe(blob, {
                model: WHISPER_MODEL,
            });
            const text = result.text?.trim();
            if (mounted.current && text) onTranscript(text);
            if (mounted.current) setState("idle");
        } catch {
            if (mounted.current) {
                setState("idle");
                setError(t("voice.error"));
            }
        }
    }

    async function start() {
        if (!client || disabled || state !== "idle") return;
        setError("");
        setState("requesting");
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1 },
            });
            if (!mounted.current) {
                for (const track of stream.getTracks()) track.stop();
                return;
            }
            const mimeType = MIME_TYPES.find((type) =>
                MediaRecorder.isTypeSupported(type),
            );
            const active = new MediaRecorder(
                stream,
                mimeType ? { mimeType } : undefined,
            );
            recorder.current = active;
            chunks.current = [];
            active.ondataavailable = ({ data }) => {
                if (data.size) chunks.current.push(data);
            };
            active.onstop = () => {
                void finish(active);
            };
            active.start(1000);
            setState("recording");
            setSeconds(0);
            timer.current = window.setInterval(() => {
                setSeconds((value) => {
                    const next = value + 1;
                    if (next >= MAX_SECONDS) {
                        const current = recorder.current;
                        if (current && current.state !== "inactive")
                            current.stop();
                    }
                    return next;
                });
            }, 1000);
        } catch (cause) {
            setState("idle");
            setError(
                cause instanceof DOMException &&
                    cause.name === "NotAllowedError"
                    ? t("voice.denied")
                    : t("voice.error"),
            );
        }
    }

    function stop() {
        const active = recorder.current;
        if (active && active.state !== "inactive") active.stop();
    }

    if (!available) return null;

    const busy = state === "requesting" || state === "transcribing";
    return (
        <div className="flex flex-wrap items-center gap-2">
            <Button
                type="button"
                intent="surface"
                size="sm"
                disabled={
                    state === "recording" ? false : disabled || busy || !client
                }
                aria-label={
                    state === "recording" ? t("voice.stop") : t("voice.dictate")
                }
                aria-pressed={state === "recording"}
                title={client ? t("voice.dictate") : t("voice.signIn")}
                onClick={() => (state === "recording" ? stop() : void start())}
            >
                <MicIcon
                    className={
                        state === "recording"
                            ? "size-4 animate-pulse"
                            : "size-4"
                    }
                />
                {state === "recording"
                    ? t("voice.stop")
                    : state === "transcribing"
                      ? t("voice.transcribing")
                      : t("voice.dictate")}
            </Button>
            {state === "recording" && (
                <Text size="xs" tone="muted" role="status">
                    {t("voice.recording", { seconds })}
                </Text>
            )}
            {!client && state === "idle" && (
                <Text size="xs" tone="muted">
                    {t("voice.signIn")}
                </Text>
            )}
            {error && (
                <Text size="xs" role="alert">
                    {error}
                </Text>
            )}
        </div>
    );
}
