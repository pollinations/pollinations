// Community model probes with no Cloudflare imports, so they can run in plain Node.
import { withTimeout } from "./delivery.js";

const HOUR_MS = 60 * 60 * 1000;
const TEXT_TIMEOUT_MS = 45_000;
const IMAGE_TIMEOUT_MS = 150_000;

// Retry budget only: this state never decides model visibility or health.
// A model is probed again 12 hours after its last probe, doubling with each
// server or protocol failure up to 6 days.
export function nextProbeAt(previous) {
    if (!previous) return 0;
    return (
        previous.lastAt + Math.min(12 * 2 ** previous.failures, 144) * HOUR_MS
    );
}

// Success, including a fallback's, and inconclusive caller or probe errors
// reset the backoff. The probe's status, stream error and the model that
// answered are kept, with the probe before, to tell two in a row.
export function recordProbe(previous, result) {
    return {
        lastAt: result.timestamp,
        failures:
            result.ok ||
            result.status === "ERR" ||
            result.status === "INVALID" ||
            (typeof result.status === "number" && result.status < 500)
                ? 0
                : (previous?.failures ?? 0) + 1,
        operation: result.operation,
        status: result.status,
        protocolError: result.protocolError,
        modelUsed: result.modelUsed,
        before: previous && {
            status: previous.status,
            protocolError: previous.protocolError,
            modelUsed: previous.modelUsed,
        },
    };
}

// The community text and image proxies to probe now: public (gen's catalog
// lists no private model) and not agents, due by their backoff, and either
// at 80% catalog health or less or hidden from listings (probes help a
// hidden model earn its way back), or without real traffic or at 80% final
// success or less in the last 4 hours. `rows` are gen's status rows for
// regular traffic over those 4 hours, which leaves the probes out, and
// legacy-API and other internal traffic too. A model's rollup counts
// final outcomes, so fallback rescues are successes; final 4xx say nothing
// of the model and are left out.
export function dueProbes(catalog, rows, schedule, now) {
    const recent = new Map(
        rows
            .filter((r) => r.is_rollup && r.total_requests > r.errors_4xx)
            .map((r) => [
                r.model,
                r.status_2xx / (r.total_requests - r.errors_4xx),
            ]),
    );
    return catalog.filter(
        (m) =>
            m.community &&
            !m.agent &&
            ["text", "image"].includes(m.category) &&
            now >= nextProbeAt(schedule[m.name]) &&
            ((m.health?.success_rate ?? 100) <= 80 ||
                m.health?.listed === false ||
                !recent.has(m.name) ||
                recent.get(m.name) <= 0.8),
    );
}

// What is kept of a model gone from the catalog, and for how long: a week,
// longer than any backoff runs.
export const FORGET_MS = 7 * 24 * 60 * 60 * 1000;

export function hasChatProbeMarker(content, marker) {
    if (typeof content !== "string") return false;
    const finalContent = content
        .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
        .replace(/<think>[\s\S]*?<\/think>/gi, "");
    // Do not accept a copy of the marker from unfinished reasoning.
    return (
        !/<(?:thought|think)>/i.test(finalContent) &&
        finalContent.toLowerCase().includes(marker.toLowerCase())
    );
}

// An error's own code tells one upstream failure from another, so it joins
// the text when it is a short plain word; anything else is left out.
const coded = (text, error) => {
    const code = String(error?.code ?? "");
    return /^[\w.-]{1,40}$/.test(code) ? `${text} (${code})` : text;
};

// A valid OpenAI-compatible stream: parseable JSON events with a `choices`
// array, exactly one terminal [DONE] and nothing after it. Never repairs,
// discards or reorders provider output.
export function parseChatStream(body) {
    let content = "";
    let model;
    let done = false;
    let dataLines = [];

    const fail = (protocolError) => ({ content, model, protocolError });
    const flushEvent = () => {
        if (!dataLines.length) return;
        const data = dataLines.join("\n");
        dataLines = [];
        if (data === "[DONE]") {
            done = true;
            return;
        }
        let chunk;
        try {
            chunk = JSON.parse(data);
        } catch {
            throw new Error("stream contained invalid JSON");
        }
        if (chunk?.error || !Array.isArray(chunk?.choices)) {
            throw new Error(
                chunk?.error?.code === "usage_missing"
                    ? "stream returned usage_missing: missing or invalid token usage"
                    : chunk?.error
                      ? coded("stream returned an error event", chunk.error)
                      : "stream event is missing a choices array",
            );
        }
        for (const choice of chunk.choices) {
            if (choice?.finish_reason === "error") {
                throw new Error(
                    coded(
                        "stream ended with finish_reason=error",
                        choice.error,
                    ),
                );
            }
            if (typeof choice?.delta?.content === "string") {
                content += choice.delta.content;
            }
        }
        // The upstream writes its own model name into its chunks, capped
        // like the listing's own upstream name.
        if (typeof chunk.model === "string" && chunk.model.trim())
            model = chunk.model.trim().slice(0, 253);
    };

    try {
        for (const line of body.split(/\r\n|\n|\r/)) {
            if (!line) {
                flushEvent();
                continue;
            }
            if (done) return fail("stream contained data after [DONE]");
            if (dataLines.includes("[DONE]")) {
                return fail("[DONE] was not terminated by a blank line");
            }
            if (line.startsWith(":")) continue;
            if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).replace(/^ /, ""));
            }
        }
        if (dataLines.length) {
            return fail("stream ended with an unterminated SSE event");
        }
        if (!done) return fail("stream is missing [DONE]");
        return { content, model };
    } catch (err) {
        return fail(err.message);
    }
}

// A cache-busted chat request with a unique marker. No max_tokens, so
// reasoning models have room for their answer; the timeout is the bound.
const textProbeRequest = (model, marker) => ({
    requestPath: "/v1/chat/completions",
    body: {
        model: model.name,
        messages: [{ role: "user", content: `Reply with exactly: ${marker}` }],
        stream: true,
        stream_options: { include_usage: true },
    },
});

// A text probe passes with the marker in the final answer of a valid
// stream. A broken stream is PROTOCOL; an answer without the marker is
// INVALID. `modelUsed` is the model that answered, from gen's header, and
// `servedModel` the last model name its upstream wrote in the stream.
export function textProbeResult(response, body, marker) {
    const {
        content,
        model: servedModel,
        protocolError,
    } = response.ok ? parseChatStream(body) : {};
    const marked = hasChatProbeMarker(content, marker);
    return {
        ok: response.ok && !protocolError && marked,
        status: protocolError
            ? "PROTOCOL"
            : response.ok && !marked
              ? "INVALID"
              : response.status,
        protocolError,
        modelUsed: response.headers.get("x-model-used"),
        servedModel,
        requestId: response.headers.get("x-request-id"),
    };
}

// 512x512 RGB PNG: a black square on white. No external host or user data.
const EDIT_IMAGE =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAFpUlEQVR42u3VwQ0AMAgDscL+O9MleLRgjxBFuiwAVsoDwEoCACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACACAAJgAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAPhAMJqHIwAACACAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACACAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgAgACYAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEgH7FaB6OAAAgAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAAACAIAAACAAAAgAAAIAgAAAIAAACAAAAgCAAAAgAAAIAIAAmABAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABABAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABABAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQBAAAAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAABAAAAQAQAAAEAAABAEAAABAAAAQAAAEAQAAAEAAAHnUBjSbeaqcV6PMAAAAASUVORK5CYII=";

// Models taking image input alternate edits and generations, starting
// with an edit; the others are only asked to generate.
export function nextImageOperation(model, previousOperation) {
    return model.input_modalities?.includes("image") &&
        previousOperation !== "edit"
        ? "edit"
        : "generate";
}

export function imageProbeRequest(model, marker, operation) {
    const edit = operation === "edit";
    return {
        requestPath: edit ? "/v1/images/edits" : "/v1/images/generations",
        body: {
            model: model.name,
            prompt: edit
                ? `Change the black square to blue. Add the label ${marker}.`
                : `A plain test card labeled ${marker}`,
            n: 1,
            ...(edit ? { image: EDIT_IMAGE } : { response_format: "b64_json" }),
        },
    };
}

// Bytes in base64 that decodes; 0 if it doesn't.
const decodedSize = (base64) => {
    try {
        return atob(base64).length;
    } catch {
        return 0;
    }
};

// An image probe passes with a real image in `b64_json`; a successful
// response without one is INVALID. A fallback's image is still a success.
export function imageProbeResult(response, body) {
    let parsed;
    try {
        parsed = JSON.parse(body);
    } catch {
        // An invalid successful body is reported as INVALID below.
    }
    const imageBase64 = parsed?.data?.[0]?.b64_json;
    const hasImage =
        typeof imageBase64 === "string" && decodedSize(imageBase64) > 100;
    return {
        ok: response.ok && hasImage,
        status: response.ok && !hasImage ? "INVALID" : response.status,
        requestId: response.headers.get("x-request-id"),
    };
}

export const MAX_TEXT_PROBE_BYTES = 256 * 1024;
export const MAX_IMAGE_PROBE_BYTES = 16 * 1024 * 1024;

// Reads a probe response body up to `maxBytes`, cancelling the stream on
// overflow or non-OK status so an untrusted community endpoint cannot OOM the
// singleton Watch Durable Object.
async function readBoundedText(res, maxBytes) {
    if (!res.ok) {
        await res.body?.cancel?.();
        return { text: "", exceeded: false };
    }
    if (!res.body) {
        const text = await res.text();
        return {
            text,
            exceeded: new TextEncoder().encode(text).byteLength > maxBytes,
        };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > maxBytes) {
                await reader.cancel();
                return { text: "", exceeded: true };
            }
            text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return { text, exceeded: false };
    } finally {
        reader.releaseLock();
    }
}

// One probe of a community model through gen, with `key`. Image models
// alternate as above, from the operation in `previous`. The timeout covers
// the whole body read, so a stalled stream can't hang the batch.
export async function probe(
    gen,
    key,
    model,
    previous,
    {
        fetchImpl = fetch,
        maxTextBytes = MAX_TEXT_PROBE_BYTES,
        maxImageBytes = MAX_IMAGE_PROBE_BYTES,
    } = {},
) {
    const timestamp = Date.now();
    const image = model.category === "image";
    const operation = image
        ? nextImageOperation(model, previous?.operation)
        : undefined;
    const marker = `${image ? "image" : "ok"}-${crypto.randomUUID().slice(0, 8)}`;
    const { requestPath, body } = image
        ? imageProbeRequest(model, marker, operation)
        : textProbeRequest(model, marker);
    const base = { model: model.name, operation };
    try {
        const result = await withTimeout(
            image ? IMAGE_TIMEOUT_MS : TEXT_TIMEOUT_MS,
            async (signal) => {
                const res = await fetchImpl(`${gen}${requestPath}`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${key}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify(body),
                    signal,
                });
                const { text, exceeded } = await readBoundedText(
                    res,
                    image ? maxImageBytes : maxTextBytes,
                );
                if (exceeded) {
                    return image
                        ? {
                              ok: false,
                              status: "INVALID",
                              requestId: res.headers.get("x-request-id"),
                          }
                        : {
                              ok: false,
                              status: "PROTOCOL",
                              protocolError: "stream exceeded size limit",
                              modelUsed: res.headers.get("x-model-used"),
                              servedModel: undefined,
                              requestId: res.headers.get("x-request-id"),
                          };
                }
                return image
                    ? imageProbeResult(res, text)
                    : textProbeResult(res, text, marker);
            },
        );
        return { ...base, timestamp, ...result };
    } catch {
        return { ...base, timestamp, ok: false, status: "ERR" };
    }
}

// Runs `task` over `items`, at most `size` at a time, as a worker pool:
// one slow probe never holds up the other slots.
export async function pool(items, size, task) {
    const results = [];
    let next = 0;
    await Promise.all(
        Array.from({ length: size }, async () => {
            while (next < items.length) {
                const i = next++;
                results[i] = await task(items[i]);
            }
        }),
    );
    return results;
}
