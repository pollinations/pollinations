import { createHmac } from "node:crypto";

const hmacHex = (key: string, message: string) =>
    createHmac("sha256", key).update(message).digest("hex");

/** Names one owner's stored inputs. An app's key keeps its inputs apart from the account's other apps. */
export function inputIdKey(
    secret: string,
    userId: string,
    appKeyId: string | null,
): string {
    return hmacHex(secret, `input\0${userId}\0${appKeyId ?? ""}`);
}

/**
 * A file a request reads while it runs. The id depends only on the owner's
 * key, the media type and the content, so a retried request finds the same
 * file and no two owners share one. An R2 rule deletes the `i_` prefix two
 * days after the last write (media.pollinations.ai/r2-lifecycle.json).
 */
export function storedInputId(
    idKey: string,
    contentType: string,
    sha256: string,
): string {
    return `i_${hmacHex(idKey, `${contentType}\0${sha256}`)}`;
}
