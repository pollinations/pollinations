import { Temporal } from "temporal-polyfill";
import { z } from "zod";

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// Largest instant Date can represent, in milliseconds from the Unix epoch.
const MAX_DATE_MILLISECONDS = 8.64e15;

function decodeJson(segment, label) {
    if (!BASE64URL.test(segment))
        throw new Error(`${label} must be non-empty unpadded base64url`);
    // A base64url string with one leftover character cannot encode any bytes.
    if (segment.length % 4 === 1)
        throw new Error(`${label} has an invalid base64url length`);
    const padded =
        segment.replaceAll("-", "+").replaceAll("_", "/") +
        "=".repeat((4 - (segment.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (character) =>
        character.charCodeAt(0),
    );
    let text;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        throw new Error(`${label} is not valid UTF-8`);
    }
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        throw new Error(`${label} is not valid JSON`);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new Error(`${label} must be a JSON object`);
    return value;
}

function isoFromSeconds(seconds) {
    const milliseconds = seconds * 1000;
    // JSON numbers can be far outside Date's range; leave those unformatted.
    if (!(Math.abs(milliseconds) <= MAX_DATE_MILLISECONDS)) return null;
    return new Date(milliseconds).toISOString();
}

export const jwtTools = [
    [
        "jwt_inspect",
        "Decode a compact JWS JSON Web Token locally and show its header, payload, signature byte count, and exp/nbf checks at an optional instant (default now). It does not verify the signature, so header and payload are unauthenticated claims. Rejects encrypted JWE tokens (5 segments), whitespace, and padded or malformed base64url. No network or model calls.",
        {
            token: z
                .string()
                .min(1)
                .max(16384)
                .describe(
                    "Compact JWT: three dot-separated unpadded base64url segments, without a Bearer prefix.",
                ),
            at: z
                .string()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "ISO 8601 instant with Z or an offset for checking exp and nbf; defaults to the current clock.",
                ),
        },
        ({ token, at }) => {
            const value = token.trim();
            if (/\s/.test(value))
                throw new Error(
                    "token must be a single compact JWT without whitespace or a Bearer prefix",
                );
            const segments = value.split(".");
            if (segments.length === 5)
                throw new Error(
                    "token is a JWE (5 segments); its payload is encrypted and cannot be inspected",
                );
            if (segments.length !== 3)
                throw new Error(
                    `token must have 3 dot-separated JWS segments, got ${segments.length}`,
                );
            const header = decodeJson(segments[0], "Header");
            if (typeof header.alg !== "string" || header.alg === "")
                throw new Error("Header must have a non-empty alg string");
            const payload = decodeJson(segments[1], "Payload");
            const signature = segments[2];
            if (signature !== "") {
                if (!BASE64URL.test(signature))
                    throw new Error("Signature must be unpadded base64url");
                if (signature.length % 4 === 1)
                    throw new Error(
                        "Signature has an invalid base64url length",
                    );
            }

            let asOf;
            if (at === undefined) asOf = Temporal.Now.instant();
            else
                try {
                    asOf = Temporal.Instant.from(at);
                } catch {
                    throw new Error(
                        "at must be an ISO 8601 instant with Z or an offset",
                    );
                }

            const nowMilliseconds = asOf.epochMilliseconds;
            const timing = { asOf: asOf.toString() };
            if (
                typeof payload.exp === "number" &&
                Number.isFinite(payload.exp)
            ) {
                timing.expiresAt = isoFromSeconds(payload.exp);
                timing.expired = nowMilliseconds >= payload.exp * 1000;
            }
            if (
                typeof payload.nbf === "number" &&
                Number.isFinite(payload.nbf)
            ) {
                timing.notBefore = isoFromSeconds(payload.nbf);
                timing.notYetValid = nowMilliseconds < payload.nbf * 1000;
            }
            if (typeof payload.iat === "number" && Number.isFinite(payload.iat))
                timing.issuedAt = isoFromSeconds(payload.iat);

            return {
                header,
                payload,
                signature: {
                    present: signature !== "",
                    bytes:
                        signature === ""
                            ? 0
                            : Math.floor((signature.length * 3) / 4),
                },
                timing,
                verified: false,
                note: "Decoded only: the signature is not verified, so the header and payload may be forged. exp and nbf are compared against the local clock or at.",
            };
        },
    ],
];
