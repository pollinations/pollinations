// Group membership permits conversation only. Permission replies belong in
// the same private chats that receive permission requests.
export function canAnswerPermission(
    access: { dmPolicy: string; allowFrom: string[] },
    chat: { type: string; id: number } | undefined,
    sender: number,
) {
    return (
        access.dmPolicy !== "disabled" &&
        chat?.type === "private" &&
        chat.id === sender &&
        access.allowFrom.includes(String(sender))
    );
}

// Permission-reply spec from anthropics/claude-cli-internal
// src/services/mcp/channelPermissions.ts — inlined (no CC repo dep).
// 5 lowercase letters a-z minus 'l'. Case-insensitive for phone autocorrect.
// Strict: no bare yes/no (conversational), no prefix/suffix chatter.
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i;

export function pendingPermissionReply(
    text: string,
    pending: ReadonlyMap<string, unknown>,
) {
    const match = PERMISSION_REPLY_RE.exec(text);
    const request_id = match?.[2]?.toLowerCase();
    if (!request_id || !pending.has(request_id)) return null;
    return {
        request_id,
        behavior: match?.[1]?.toLowerCase().startsWith("y") ? "allow" : "deny",
    };
}

// A departure update can be missed. Never reuse a previous membership check.
export async function hasGroupOwner(
    owners: Iterable<string>,
    getMember: (id: number) => Promise<{ status: string; is_member?: boolean }>,
) {
    for (const id of owners) {
        try {
            const member = await getMember(Number(id));
            if (
                ["creator", "administrator", "member"].includes(
                    member.status,
                ) ||
                (member.status === "restricted" && member.is_member)
            )
                return true;
        } catch {
            // Telegram error details can contain credentials.
            console.warn("telegram channel: owner membership lookup failed");
        }
    }
    return false;
}
