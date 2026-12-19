// Group membership permits chat only. Both reply paths consume the same request.
export function permissionReply<T>(
    pending: Map<string, T>,
    requestId: string,
    access: { dmPolicy: string; allowFrom: string[] },
    chat: { type: string; id: number } | undefined,
    sender: number,
    behavior: string,
) {
    if (
        access.dmPolicy === "disabled" ||
        chat?.type !== "private" ||
        chat.id !== sender ||
        !access.allowFrom.includes(String(sender))
    )
        return;

    const details = pending.get(requestId);
    if (behavior !== "more") pending.delete(requestId);
    return details;
}
