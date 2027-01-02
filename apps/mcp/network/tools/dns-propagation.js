import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

const DNS_STATUS = {
    0: "NOERROR",
    1: "FORMERR",
    2: "SERVFAIL",
    3: "NXDOMAIN",
    4: "NOTIMP",
    5: "REFUSED",
};

const NAME = /^(?:\.|(?:[a-zA-Z0-9_*-]{1,63}\.)*[a-zA-Z0-9_*-]{1,63}\.?)$/;
const TYPE = /^(?:[a-zA-Z][a-zA-Z0-9-]*|\d{1,5})$/;

const PROVIDERS = [
    {
        id: "cloudflare",
        host: "cloudflare-dns.com",
        path: "/dns-query",
        accept: "application/dns-json",
    },
    {
        id: "google",
        host: "dns.google",
        path: "/resolve",
        accept: "application/json",
    },
    {
        id: "adguard",
        host: "dns.adguard-dns.com",
        path: "/resolve",
        accept: "application/json",
    },
];

function validateInput(name, type) {
    const recordType = String(type);
    if (!NAME.test(name))
        throw new Error("Use a DNS name in ASCII/punycode, or . for the root.");
    if (
        !TYPE.test(recordType) ||
        (/^\d+$/.test(recordType) && Number(recordType) > 65535)
    )
        throw new Error(
            "DNS type must be a record name or a number up to 65535.",
        );
    return recordType;
}

function answersOf(data) {
    if (data.Answer !== undefined && !Array.isArray(data.Answer))
        throw new Error("DNS resolver returned an unexpected Answer field.");
    return (data.Answer ?? []).slice(0, 100).map((record) => ({
        name: typeof record?.name === "string" ? record.name : null,
        type: Number.isInteger(record?.type) ? record.type : null,
        ttl: Number.isInteger(record?.TTL)
            ? record.TTL
            : Number.isInteger(record?.ttl)
              ? record.ttl
              : null,
        data: typeof record?.data === "string" ? record.data : null,
    }));
}

async function queryProvider(provider, name, type) {
    const url = new URL(`https://${provider.host}${provider.path}`);
    url.searchParams.set("name", name);
    url.searchParams.set("type", type);
    try {
        const response = await fetch(url, {
            headers: {
                Accept: provider.accept,
                "User-Agent":
                    "Pollinations-Network/1.0 (hello@pollinations.ai)",
            },
            redirect: "manual",
            signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return {
                provider: provider.id,
                status: "error",
                error: `HTTP ${response.status}${response.status === 429 ? " rate limited" : ""}`,
            };
        }
        const data = JSON.parse(
            await readResponseText(
                response,
                65536,
                () => new Error("DNS response exceeds 64 KiB"),
            ),
        );
        if (!data || typeof data !== "object" || !Number.isInteger(data.Status))
            return {
                provider: provider.id,
                status: "error",
                error: "unexpected response",
            };
        return {
            provider: provider.id,
            status: "ok",
            dnsStatus: {
                code: data.Status,
                name: DNS_STATUS[data.Status] ?? "UNKNOWN",
            },
            answers: answersOf(data),
            ...(data.TC === true ? { truncated: true } : {}),
        };
    } catch (error) {
        return {
            provider: provider.id,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

export async function dnsPropagation({ name, type }) {
    const recordType = validateInput(name, type);
    const resolvers = await Promise.all(
        PROVIDERS.map((provider) => queryProvider(provider, name, recordType)),
    );
    const successful = resolvers.filter((result) => result.status === "ok");
    if (successful.length === 0)
        throw new Error(
            `No DNS resolver answered successfully: ${resolvers
                .map((result) => `${result.provider}: ${result.error}`)
                .join("; ")}`,
        );
    const fingerprints = successful.map(
        (result) =>
            `${result.dnsStatus.code}|${result.answers
                .map((answer) => `${answer.type}:${answer.data}`)
                .sort()
                .join(",")}`,
    );
    return {
        name,
        type: recordType.toUpperCase(),
        consistent:
            successful.length >= 2
                ? fingerprints.every(
                      (fingerprint) => fingerprint === fingerprints[0],
                  )
                : null,
        responders: successful.length,
        resolvers,
    };
}

export const dnsPropagationTools = [
    [
        "dns_propagation",
        "Compare a DNS answer across Cloudflare, Google and AdGuard public resolvers to spot propagation differences. Returns each resolver's DNS status and up to 100 answer records plus whether the successful resolvers agree. A cached resolver view, not a DNSSEC validation or security check. No caller credentials are sent.",
        {
            name: z
                .string()
                .trim()
                .min(1)
                .max(254)
                .regex(
                    NAME,
                    "Use a DNS name in ASCII/punycode, or . for the root.",
                )
                .describe(
                    "DNS name in ASCII/punycode, or . for the root; underscores for TXT/SRV records are supported",
                ),
            type: z
                .union([
                    z
                        .string()
                        .trim()
                        .min(1)
                        .max(16)
                        .regex(/^(?:[a-zA-Z][a-zA-Z0-9-]*|\d{1,5})$/)
                        .refine(
                            (value) =>
                                !/^\d+$/.test(value) || Number(value) <= 65535,
                            "DNS type must be at most 65535",
                        ),
                    z.number().int().min(0).max(65535),
                ])
                .default("A")
                .describe("DNS record type such as A, AAAA, MX, TXT or 16"),
        },
        dnsPropagation,
    ],
];
