import { CodeBlock, Eyebrow, Heading, Text } from "@pollinations/ui";

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

// Speech models whose default response is WAV when no response_format is sent.
const WAV_DEFAULT_SPEECH_MODELS = new Set([
    "google/gemini-3.8-flash-tts",
    "google/gemini-3.8-flash-lite-tts",
    "qwen/qwen3-tts-flash",
    "qwen/qwen-audio-3.0-tts-flash",
]);

export function apiExample(
    url: string,
    fields?: Record<string, unknown>,
): string {
    if (!fields) {
        if (import.meta.env.VITE_ISOLATED_STAGING !== "1") return url;
        const endpoint = new URL(url);
        endpoint.searchParams.delete("key");
        return `curl ${shellQuote(endpoint.href)} -H 'Authorization: Bearer YOUR_API_KEY'`;
    }

    const command = [
        `curl ${shellQuote(url)}`,
        `  -H ${shellQuote("Authorization: Bearer YOUR_API_KEY")}`,
    ];
    const decision = url.endsWith("/alpha/decisions");
    const responses = url.endsWith("/v1/responses");
    if (decision || responses || url.endsWith("/v1/audio/speech")) {
        command.push(
            `  -H ${shellQuote("Content-Type: application/json")}`,
            `  -d ${shellQuote(JSON.stringify(fields))}`,
        );
    } else {
        command.push(
            ...Object.entries(fields).map(
                ([name, value]) =>
                    `  -F ${shellQuote(`${name}=${name === "file" ? `@${value}` : value}`)}`,
            ),
        );
    }
    if (url.endsWith("/alpha/audio/stem-separation")) {
        command.push("  -o stems.zip");
    } else if (
        !decision &&
        !responses &&
        !url.endsWith("/v1/audio/transcriptions")
    ) {
        const wav =
            url.endsWith("/v1/audio/speech") &&
            typeof fields.model === "string" &&
            WAV_DEFAULT_SPEECH_MODELS.has(fields.model);
        command.push(`  -o output.${wav ? "wav" : "mp3"}`);
    }
    return command.join(" \\\n");
}

export function ApiUrlCard({
    url,
    fields,
    pendingMessage,
}: {
    url: string;
    fields?: Record<string, unknown>;
    pendingMessage?: string;
}) {
    const example = apiExample(url, fields);

    return (
        <section
            aria-label="API quickstart"
            className="mt-12 min-w-0 space-y-3"
        >
            <div className="flex flex-col gap-1">
                <Eyebrow>For developers</Eyebrow>
                <Heading as="h2" size="card">
                    Use it from the API
                </Heading>
            </div>
            {pendingMessage ? (
                <div className="polli-surface-card space-y-1 rounded-card bg-surface-opaque p-3.5 sm:p-4">
                    <code className="block font-mono text-sm text-theme-text-strong [overflow-wrap:anywhere]">
                        POST {url}
                    </code>
                    <Text size="sm" tone="muted">
                        {pendingMessage}
                    </Text>
                </div>
            ) : (
                <CodeBlock
                    code={example}
                    language={example.startsWith("curl ") ? "cURL" : "URL"}
                    codeClassName="text-sm! leading-7!"
                />
            )}
        </section>
    );
}
