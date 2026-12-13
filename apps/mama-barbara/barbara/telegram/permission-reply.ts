export const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i;

export type PermissionReplyDecision = {
    request_id: string;
    behavior: "allow" | "deny";
};

/**
 * Permission prompts are DM-only and allowlist-only: group members can be
 * delivered through gate() when a group has no per-group allowlist, so
 * group messages and non-allowlisted senders must never approve or deny
 * Claude Code tool permissions.
 */
export function isAuthorizedPermissionSender(params: {
    chatType: string | undefined;
    senderId: string;
    allowFrom: readonly string[];
}): boolean {
    return (
        params.chatType === "private" &&
        params.allowFrom.includes(params.senderId)
    );
}

export function parseAuthorizedPermissionReply(params: {
    text: string;
    chatType: string | undefined;
    senderId: string;
    allowFrom: readonly string[];
    injectTmux: boolean;
}): PermissionReplyDecision | null {
    if (params.injectTmux) return null;
    if (!isAuthorizedPermissionSender(params)) return null;
    const match = PERMISSION_REPLY_RE.exec(params.text);
    if (!match) return null;
    return {
        request_id: match[2]!.toLowerCase(),
        behavior: match[1]!.toLowerCase().startsWith("y") ? "allow" : "deny",
    };
}
