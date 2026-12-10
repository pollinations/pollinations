import { IconButton, MicIcon } from "@pollinations/ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { matchVoiceCommand, type VoiceCommand } from "./voice-command";

type RecognitionAlternative = { transcript: string };
type RecognitionResult = ArrayLike<RecognitionAlternative>;
type RecognitionEvent = { results: ArrayLike<RecognitionResult> };
type RecognitionError = { error?: string };

type SpeechRecognitionLike = {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    maxAlternatives: number;
    start: () => void;
    stop: () => void;
    abort: () => void;
    onresult: ((event: RecognitionEvent) => void) | null;
    onerror: ((event: RecognitionError) => void) | null;
    onend: (() => void) | null;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | undefined {
    const global = window as unknown as {
        SpeechRecognition?: SpeechRecognitionCtor;
        webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return global.SpeechRecognition ?? global.webkitSpeechRecognition;
}

/**
 * One-shot voice navigation. The browser's speech recognizer only turns
 * speech into text; the action is chosen by our own small command matcher.
 */
export function VoiceCommandButton() {
    const { locale, t } = useI18n();
    const navigate = useNavigate();
    const [supported, setSupported] = useState(false);
    const [listening, setListening] = useState(false);
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const recognition = useRef<SpeechRecognitionLike | null>(null);
    const timer = useRef<number | undefined>(undefined);

    useEffect(() => {
        setSupported(!!recognitionCtor());
        return () => {
            if (timer.current !== undefined) window.clearTimeout(timer.current);
            recognition.current?.abort();
        };
    }, []);

    function run(command: VoiceCommand) {
        if (command.kind === "route" || command.kind === "legal") {
            navigate({ to: command.to });
        } else if (command.kind === "external") {
            window.open(command.href, "_blank", "noopener,noreferrer");
        } else {
            const reduced = window.matchMedia(
                "(prefers-reduced-motion: reduce)",
            ).matches;
            const amount = window.innerHeight * 0.75;
            window.scrollBy({
                top: command.direction === "down" ? amount : -amount,
                behavior: reduced ? "auto" : "smooth",
            });
        }
    }

    function stop() {
        if (timer.current !== undefined) window.clearTimeout(timer.current);
        timer.current = undefined;
        recognition.current?.stop();
        recognition.current = null;
        setListening(false);
    }

    function start() {
        const Ctor = recognitionCtor();
        if (!Ctor) return;
        const active = new Ctor();
        recognition.current = active;
        active.lang = locale === "zh-CN" ? "zh-CN" : "en-US";
        active.continuous = false;
        active.interimResults = false;
        active.maxAlternatives = 3;
        setError("");
        setMessage("");
        active.onresult = (event) => {
            const alternatives = event.results[0];
            if (!alternatives) {
                setMessage(t("voice.noMatch"));
                return;
            }
            for (let index = 0; index < alternatives.length; index += 1) {
                const command = matchVoiceCommand(
                    alternatives[index].transcript,
                );
                if (command) {
                    run(command);
                    setMessage("");
                    return;
                }
            }
            setMessage(t("voice.noMatch"));
        };
        active.onerror = (event) => {
            setError(
                event.error === "not-allowed"
                    ? t("voice.navDenied")
                    : t("voice.error"),
            );
        };
        active.onend = () => {
            if (timer.current !== undefined) window.clearTimeout(timer.current);
            timer.current = undefined;
            recognition.current = null;
            setListening(false);
        };
        try {
            active.start();
            setListening(true);
            timer.current = window.setTimeout(stop, 8000);
        } catch {
            setError(t("voice.error"));
            setListening(false);
            recognition.current = null;
        }
    }

    if (!supported) return null;

    return (
        <div className="relative flex items-center">
            <IconButton
                variant="ghost"
                size="md"
                aria-label={t("voice.nav")}
                title={t("voice.nav")}
                aria-pressed={listening}
                onClick={() => (listening ? stop() : start())}
            >
                <MicIcon
                    className={listening ? "h-4 w-4 animate-pulse" : "h-4 w-4"}
                />
            </IconButton>
            {(listening || message || error) && (
                <span
                    role="status"
                    className="absolute right-0 top-full z-40 mt-2 w-max max-w-64 rounded-md bg-surface-opaque px-3 py-1.5 text-xs text-theme-text-base shadow-lg ring-1 ring-theme-border"
                >
                    {error || message || t("voice.listening")}
                </span>
            )}
        </div>
    );
}
