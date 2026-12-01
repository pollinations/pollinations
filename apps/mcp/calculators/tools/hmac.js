import { z } from "zod";

function toHex(bytes) {
    return [...bytes]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

function toBase64(bytes) {
    return btoa(String.fromCharCode(...bytes));
}

function toBase64Url(bytes) {
    return toBase64(bytes)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

function decodeHex(value) {
    if (value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
        return null;
    }
    const bytes = new Uint8Array(value.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
}

function decodeBase64(value) {
    if (
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            value,
        )
    ) {
        return null;
    }
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    // Reject non-canonical encodings (e.g. non-zero trailing padding bits).
    if (toBase64(bytes) !== value) {
        return null;
    }
    return bytes;
}

function decodeBase64Url(value) {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
        return null;
    }
    const padLength = (4 - (value.length % 4)) % 4;
    const standard =
        value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLength);
    const bytes = decodeBase64(standard);
    if (!bytes || toBase64Url(bytes) !== value) {
        return null;
    }
    return bytes;
}

function decodeKey(key, keyEncoding) {
    if (keyEncoding === "utf8") {
        return new TextEncoder().encode(key);
    }
    if (keyEncoding === "hex") {
        const bytes = decodeHex(key);
        if (!bytes || bytes.length === 0) {
            throw new Error(
                "key is not valid hex: expected a non-empty even number of hexadecimal characters.",
            );
        }
        return bytes;
    }
    const bytes = decodeBase64(key);
    if (!bytes || bytes.length === 0) {
        throw new Error(
            "key is not valid base64: expected a non-empty canonical base64 string.",
        );
    }
    return bytes;
}

function encodeSignature(bytes, encoding) {
    if (encoding === "hex") return toHex(bytes);
    if (encoding === "base64") return toBase64(bytes);
    return toBase64Url(bytes);
}

function decodeSignature(value, encoding) {
    if (encoding === "hex") return decodeHex(value);
    if (encoding === "base64") return decodeBase64(value);
    return decodeBase64Url(value);
}

export const hmacTools = [
    [
        "hmac_sign",
        "Compute or verify an HMAC message authentication code with Web Crypto, locally. Supports SHA-256, SHA-384, and SHA-512 with hex, base64, or base64url output, and constant-time verification against an expected signature; no network or model calls.",
        {
            text: z
                .string()
                .max(100_000)
                .describe("Message text to sign or verify; encoded as UTF-8."),
            key: z
                .string()
                .min(1)
                .max(10_000)
                .describe(
                    "HMAC secret key, decoded according to key_encoding.",
                ),
            key_encoding: z
                .enum(["utf8", "hex", "base64"])
                .default("utf8")
                .describe("Encoding of key: utf8, hex, or base64."),
            algorithm: z
                .enum(["SHA-256", "SHA-384", "SHA-512"])
                .default("SHA-256")
                .describe("HMAC hash algorithm."),
            encoding: z
                .enum(["hex", "base64", "base64url"])
                .default("hex")
                .describe("Output encoding for the signature."),
            expected: z
                .string()
                .optional()
                .describe(
                    "Optional expected signature to verify in constant time (case-insensitive for hex, exact match for base64/base64url).",
                ),
        },
        async ({ text, key, key_encoding, algorithm, encoding, expected }) => {
            const keyBytes = decodeKey(key, key_encoding);
            const data = new TextEncoder().encode(text);
            const cryptoKey = await crypto.subtle.importKey(
                "raw",
                keyBytes,
                { name: "HMAC", hash: algorithm },
                false,
                ["sign", "verify"],
            );
            const macBytes = new Uint8Array(
                await crypto.subtle.sign("HMAC", cryptoKey, data),
            );
            const signature = encodeSignature(macBytes, encoding);
            const result = {
                algorithm,
                encoding,
                signature,
                byteLength: macBytes.length,
            };
            if (expected !== undefined) {
                const expectedBytes = decodeSignature(expected, encoding);
                result.valid =
                    expectedBytes !== null &&
                    expectedBytes.length === macBytes.length &&
                    (await crypto.subtle.verify(
                        "HMAC",
                        cryptoKey,
                        expectedBytes,
                        data,
                    ));
            }
            return result;
        },
    ],
];
