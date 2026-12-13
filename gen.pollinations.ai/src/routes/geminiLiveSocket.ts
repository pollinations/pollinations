import type { Usage } from "@shared/registry/registry.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import googleCloudAuth from "@/text/auth/googleCloudAuth.ts";
import { syncTextEnvironment } from "@/text/environment.ts";
import {
    type FallbackCandidate,
    fallbackCandidates,
    withModelFallback,
} from "../fallback.ts";
import { createGeminiLiveEvents } from "./geminiLiveEvents.ts";
import { createGeminiTranscribeEvents } from "./geminiTranscribeEvents.ts";

export const GEMINI_LIVE = "google/gemini-3.8-live";
export const GEMINI_TRANSCRIBE = "google/gemini-3.5-transcribe-live";
const TRANSCRIPTION_RECEIPT_TIMEOUT_MS = 45_000;

async function route(c: Context<Env>, id: string) {
    const us = id.endsWith(":google:us");
    const model = id.split(":")[0].slice("google/".length);
    const location = us
        ? "us"
        : id === GEMINI_TRANSCRIBE
          ? "global"
          : "us-central1";
    const host = us
        ? "aiplatform.us.rep.googleapis.com"
        : location === "global"
          ? "aiplatform.googleapis.com"
          : "us-central1-aiplatform.googleapis.com";
    syncTextEnvironment(c.env);
    const token = await googleCloudAuth.getAccessToken();
    if (!token) throw new Error("Gemini Live route unavailable");
    return {
        url: `https://${host}/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`,
        headers: new Headers({ Authorization: `Bearer ${token}` }),
        model: `projects/${c.env.GOOGLE_PROJECT_ID}/locations/${location}/publishers/google/models/${model}`,
    };
}

export function proxyGeminiLive(
    c: Context<Env>,
    billing: {
        select: (candidate: FallbackCandidate) => void;
        usage: (usage: Usage) => void;
        settle: () => void;
        /** The client left with a turn in flight; a settle without it costs the hold. */
        abandon: () => void;
        /** The in-flight turn resolved after the client left. */
        resume: () => void;
        /** Receives the way to end the session when its funds run out. */
        stop: (end: (message: string) => void) => void;
    },
): Response {
    const [client, downstream] = Object.values(new WebSocketPair()) as [
        WebSocket,
        WebSocket,
    ];
    const lifetime = new AbortController();
    let selected: WebSocket | undefined;
    let started = false;
    let disconnected = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let turnTimer: ReturnType<typeof setTimeout> | undefined;
    // Only one bounded turn can await setup. Session configuration is sent in setup itself.
    const queue: string[] = [];
    const sendClient = (event: object) => {
        if (!disconnected && downstream.readyState === WebSocket.OPEN)
            downstream.send(JSON.stringify(event));
    };
    const finish = (message?: string, code = "provider_error") => {
        if (lifetime.signal.aborted) return;
        clearTimeout(drainTimer);
        clearTimeout(turnTimer);
        lifetime.abort();
        queue.length = 0;
        const providerFailed = code === "provider_error";
        if (message) {
            if (providerFailed)
                c.get("log")
                    .getChild("realtime")
                    .error("Gemini Live session failed: {message}", {
                        message,
                    });
            sendClient({
                type: "error",
                event_id: `event_${crypto.randomUUID()}`,
                error: {
                    type: providerFailed
                        ? "server_error"
                        : "invalid_request_error",
                    code,
                    message,
                },
            });
        }
        if (selected?.readyState === WebSocket.OPEN) selected.close();
        if (downstream.readyState !== WebSocket.CLOSED)
            downstream.close(
                message ? (providerFailed ? 1011 : 1008) : 1000,
                message,
            );
        billing.settle();
    };
    billing.stop((message) => finish(message, "insufficient_balance"));

    const model = c.var.model.resolved;
    const transcribing = model === GEMINI_TRANSCRIBE;
    const createEvents = transcribing
        ? createGeminiTranscribeEvents
        : createGeminiLiveEvents;
    let queuedBytes = 0;
    const events = createEvents({
        model,
        sendClient,
        onUsage: billing.usage,
        onCommit() {
            if (lifetime.signal.aborted) return;
            // Start at commit so this also bounds a turn queued during setup.
            // Close on timeout because late provider frames have no turn ID.
            turnTimer = setTimeout(
                () =>
                    finish(
                        "Gemini transcription timed out waiting for terminal usage",
                    ),
                TRANSCRIPTION_RECEIPT_TIMEOUT_MS,
            );
        },
        cancelUnsentTurn() {
            if (selected) return false;
            queue.length = 0;
            return true;
        },
        sendGoogle(event) {
            if (lifetime.signal.aborted) return;
            const frame = JSON.stringify(event);
            if (selected) selected.send(frame);
            else {
                if (
                    transcribing &&
                    (queue.length >= 1024 ||
                        queuedBytes + frame.length > 8 * 1024 * 1024)
                )
                    return finish("Gemini transcription setup buffer exceeded");
                queue.push(frame);
                if (transcribing) queuedBytes += frame.length;
            }
        },
        requestSetup() {
            if (started) return;
            started = true;
            const candidates = fallbackCandidates(c.var.model).filter(
                ({ id }) => id === model || id === `${model}:google:us`,
            );
            c.executionCtx.waitUntil(
                withModelFallback(
                    candidates,
                    connect,
                    undefined,
                    undefined,
                    () => !selected && !lifetime.signal.aborted,
                ).catch(() =>
                    finish("Unable to establish a Gemini Live session"),
                ),
            );
        },
    });

    async function connect(candidate: FallbackCandidate) {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), 10_000);
        const signal = AbortSignal.any([lifetime.signal, deadline.signal]);
        try {
            // Bound token refresh as well as the WebSocket upgrade and setup.
            const aborted = new Promise<never>((_, reject) => {
                if (signal.aborted)
                    reject(new Error("Gemini Live setup aborted"));
                else
                    signal.addEventListener(
                        "abort",
                        () => reject(new Error("Gemini Live setup aborted")),
                        { once: true },
                    );
            });
            await Promise.race([handshake(candidate, signal), aborted]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function handshake(
        candidate: FallbackCandidate,
        signal: AbortSignal,
    ) {
        const { url, headers, model } = await route(c, candidate.id);
        signal.throwIfAborted();
        headers.set("Upgrade", "websocket");
        const response = await fetch(url, { headers, signal });
        const socket = response.webSocket;
        if (!socket) {
            await response.body?.cancel();
            throw new Error("Gemini Live upgrade failed");
        }
        // No content leaves the queue until Google acknowledges setup. After that
        // point a disconnect belongs to this session and can never trigger replay.
        await new Promise<void>((resolve, reject) => {
            let ready = false;
            let failed = false;
            const failSetup = () => {
                if (failed || ready) return;
                failed = true;
                signal.removeEventListener("abort", failSetup);
                if (socket.readyState === WebSocket.OPEN) socket.close();
                reject(new Error("Gemini Live setup failed"));
            };
            const providerClosed = () => {
                if (!ready) return failSetup();
                finish(
                    events.pendingTurn()
                        ? "Gemini Live ended before terminal usage"
                        : undefined,
                );
            };
            socket.binaryType = "arraybuffer";
            socket.addEventListener("close", providerClosed);
            socket.addEventListener("error", () => {
                if (!ready) return failSetup();
                finish("Gemini Live connection failed");
            });
            socket.addEventListener("message", ({ data }) => {
                if (failed || lifetime.signal.aborted) return;
                try {
                    const frame = JSON.parse(
                        typeof data === "string"
                            ? data
                            : new TextDecoder().decode(data),
                    );
                    if (!ready) {
                        if (!frame?.setupComplete) return failSetup();
                        billing.select(candidate);
                        selected = socket;
                        ready = true;
                        signal.removeEventListener("abort", failSetup);
                        resolve();
                        for (const payload of queue) socket.send(payload);
                        queue.length = 0;
                    } else {
                        events.google(frame);
                        if (!events.pendingTurn()) {
                            clearTimeout(turnTimer);
                            if (disconnected) {
                                // The in-flight turn resolved; settle bills
                                // what it reported, not the hold.
                                billing.resume();
                                finish();
                            }
                        }
                    }
                } catch {
                    if (!ready) return failSetup();
                    finish(
                        "Gemini Live returned an invalid response or incomplete usage",
                    );
                }
            });
            socket.accept();
            signal.addEventListener("abort", failSetup, { once: true });
            if (signal.aborted) return failSetup();
            try {
                socket.send(JSON.stringify(events.setup(model)));
            } catch {
                failSetup();
            }
        });
    }

    const disconnect = () => {
        if (disconnected || lifetime.signal.aborted) return;
        disconnected = true;
        if (selected && "disconnect" in events) events.disconnect();
        if (selected && events.pendingTurn()) {
            // The client left with a turn in flight. Mark the session so a
            // settlement without the turn's usage charges the hold instead
            // of releasing it, then give Google a bounded opportunity to
            // report that usage.
            billing.abandon();
            if (!("disconnect" in events)) {
                // Live turns have no commit to prompt a receipt; ask Vertex
                // to end the turn so its usage can arrive during the drain.
                try {
                    events.client({ type: "response.cancel" });
                } catch {
                    // A turn already cancelling needs no second request.
                }
            }
            c.executionCtx.waitUntil(
                new Promise<void>((resolve) => {
                    lifetime.signal.addEventListener("abort", () => resolve(), {
                        once: true,
                    });
                    drainTimer = setTimeout(
                        () => finish("Gemini Live ended before terminal usage"),
                        15_000,
                    );
                }),
            );
        } else finish();
    };
    downstream.addEventListener("close", disconnect);
    downstream.addEventListener("error", disconnect);
    downstream.addEventListener("message", ({ data }) => {
        if (disconnected || lifetime.signal.aborted) return;
        try {
            events.client(typeof data === "string" ? JSON.parse(data) : null);
        } catch {
            finish("Invalid Gemini Live realtime frame");
        }
    });
    downstream.accept({ allowHalfOpen: true });
    events.start();
    return new Response(null, { status: 101, webSocket: client });
}
