import { bytesToHex } from "./client-ip.ts";

async function hmacHex(key: string, message: string): Promise<string> {
    const encoder = new TextEncoder();
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(key),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    return bytesToHex(
        await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message)),
    );
}

/** Names one owner's stored inputs. An app's key keeps its inputs apart from the account's other apps. */
export function inputIdKey(
    secret: string,
    userId: string,
    appKeyId: string | null,
): Promise<string> {
    return hmacHex(secret, `input\0${userId}\0${appKeyId ?? ""}`);
}

/**
 * An input file stored in its owner's media library. The id depends only on
 * the owner's key, the media type and the content, so a retried request
 * stores nothing new, and no two owners share a file.
 */
export function storedInputId(
    idKey: string,
    contentType: string,
    sha256: string,
): Promise<string> {
    return hmacHex(idKey, `${contentType}\0${sha256}`);
}
