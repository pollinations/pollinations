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
