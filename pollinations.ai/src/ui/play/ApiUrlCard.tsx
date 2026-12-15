import {
    Button,
    CopyButton,
    CopyStateIcon,
    Eyebrow,
    Heading,
    Text,
} from "@pollinations/ui";
import { Fragment } from "react";

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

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
        command.push("  -o output.mp3");
    }
    return command.join(" \\\n");
}

/** Lets long URLs wrap after "/", "?" and "&" instead of inside a word. */
function withBreaks(text: string) {
    let offset = 0;
    return text.split(/(?<=[/?&])/).map((part) => {
        const key = offset;
        offset += part.length;
        return (
            <Fragment key={key}>
                {key > 0 && <wbr />}
                {part}
            </Fragment>
        );
    });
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
                <CopyButton
                    value={example}
                    aria-label="Copy API example"
                    className="polli-surface-card relative block w-full min-w-0 select-none rounded-card bg-surface-opaque min-h-16 p-3.5 pr-16 text-left transition-colors hover:bg-surface-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-theme-text-soft sm:p-4 sm:pr-16"
                >
                    {(copied) => (
                        <>
                            <code className="block whitespace-pre-wrap font-mono text-sm leading-7 text-theme-text-strong [overflow-wrap:anywhere]">
                                {withBreaks(example)}
                            </code>
                            <Button
                                as="span"
                                intent="neutral"
                                size="icon"
                                aria-hidden="true"
                                className="absolute top-3 right-3 polli:h-10 polli:w-10"
                            >
                                <CopyStateIcon
                                    copied={copied}
                                    className="h-4 w-4"
                                    style={{ color: "inherit" }}
                                />
                            </Button>
                        </>
                    )}
                </CopyButton>
            )}
        </section>
    );
}
