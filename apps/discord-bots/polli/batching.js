// Per-channel admission, pending-message batching and the inline "polli"
// casual-mention helpers. Ported from the old Python Polli (src/bot.py
// process_message / _process_message / handle_inline_polli_mention).

/** Joined into the running model input when a message arrives mid-turn. */
export function describePending(items) {
    return items.flatMap((item) => {
        const message = item.sourceMessage;
        const notices = [...(item.videoUrls ?? []), ...(item.fileUrls ?? [])];
        const body =
            item.text +
            (notices.length
                ? `\nAttached video/files:\n${notices.join("\n")}`
                : "");
        return [
            {
                role: "system",
                content: `Another message arrived: ID ${message.id}; author <@${message.author.id}>. Include it in your reply choices; earlier drafts have not been delivered.`,
            },
            {
                role: "user",
                content: [
                    { type: "text", text: body },
                    ...(item.imageUrls ?? []).map((url) => ({
                        type: "image_url",
                        image_url: { url },
                    })),
                ],
            },
        ];
    });
}

// The one failure notice, the old Polli's wording.
export const FAILURE_TEXT =
    "Sorry, I had trouble processing that. Could you try again?";

/**
 * Admission: one request runs per channel at a time; others queue behind it
 * (different channels run concurrently). `run(request, turn)` returns the
 * deferred requests (or nothing) which are re-queued at the front and run
 * under their own author. `turn`:
 *  - batch: requests answered together (starts as [request])
 *  - takePending({ allowMixed, evidence }): moves queued requests into batch
 *    and returns them. Same-author requests always join; other authors only
 *    when allowMixed, the turn carries no evidence, and canRead(channel, user)
 *    (view channel + read history). Requests without sourceMessage never join.
 *  - mixed: sticky, true once another author joined
 *  - authorIds(): distinct author ids in batch, for tools.js sharedRole
 *    (roles.map -> sharedRole). While mixed, treat the turn as read-only.
 * `refreshHistory(request, excludedMessageIds)` optionally re-fetches thread
 * history for the next request after one has completed.
 * A failed turn is reported in the channel and the queue keeps draining.
 */
export function createBatcher({
    run,
    canRead = () => true,
    refreshHistory,
    log = () => {},
}) {
    const queues = new Map();

    function makeTurn(request, batch, queue) {
        const turn = {
            batch,
            mixed: false,
            authorIds: () => [...new Set(batch.map((r) => r.user.id))],
            waiting: () => queue.length,
            takePending({ allowMixed = false, evidence = false } = {}) {
                const pending = [];
                const remaining = [];
                for (const item of queue) {
                    const same = item.user.id === request.user.id;
                    const mixable = allowMixed && !evidence;
                    if (
                        item.sourceMessage &&
                        (same ||
                            (mixable && canRead(request.channel, item.user)))
                    )
                        pending.push(item);
                    else remaining.push(item);
                }
                queue.splice(0, queue.length, ...remaining);
                batch.push(...pending);
                if (pending.some((item) => item.user.id !== request.user.id))
                    turn.mixed = true;
                return pending;
            },
        };
        return turn;
    }

    async function submit(request) {
        const id = request.channel.id;
        if (queues.has(id)) {
            queues.get(id).push(request);
            return;
        }
        const queue = [request];
        queues.set(id, queue);
        let completed = false;
        try {
            while (queue.length) {
                if (completed && refreshHistory) {
                    const excluded = new Set(
                        queue
                            .filter((r) => r.sourceMessage)
                            .map((r) => r.sourceMessage.id),
                    );
                    await refreshHistory(queue[0], excluded);
                }
                const current = queue.shift();
                const batch = [current];
                try {
                    const deferred = await run(
                        current,
                        makeTurn(current, batch, queue),
                    );
                    queue.unshift(...(deferred ?? []));
                } catch (error) {
                    log(error);
                    const ids = [
                        ...new Set(batch.map((r) => String(r.user.id))),
                    ];
                    // A failed notice must not drop the rest of the queue.
                    // The requesters are pinged, as the old Polli did.
                    await request.channel
                        .send({
                            content: `${ids.map((id) => `<@${id}>`).join(" ")} ${FAILURE_TEXT}`,
                            allowedMentions: { parse: [], users: ids },
                        })
                        .catch(log);
                }
                completed = true;
            }
        } finally {
            queues.delete(id);
        }
    }

    return { submit, isBusy: (channelId) => queues.has(channelId) };
}

// ---- inline "polli" casual mention ----------------------------------------

export const INLINE_HISTORY_LIMIT = 21; // 20 messages of context + the trigger
export const INLINE_MEDIA_PLACEHOLDER =
    "[User mentioned polli with media/files - respond briefly and naturally]";
export const INLINE_SYSTEM_PROMPT =
    "You are Polli responding inline. Be EXTREMELY SHORT. " +
    "Ideal: 1-5 WORDS. Max: 1 sentence if absolutely necessary. " +
    "Examples of GOOD responses: " +
    "'yep works fine' / 'nope, down' / 'try gen.pollinations.ai' / 'doc search empty' " +
    "Examples of BAD responses: " +
    "'It seems the doc search is running but empty...' (TOO LONG) " +
    "Talk like texting a friend - minimal words, maximum info. " +
    "For anything complex, say '@polli for details'.";

/**
 * Chat history for an inline mention. `fetched` is Discord's newest-first
 * fetch (INLINE_HISTORY_LIMIT messages); the trigger is skipped and the rest
 * returned oldest-first. Bot authors become assistant turns. `identify(author)`
 * names a user; reply with `[INLINE_SYSTEM_PROMPT system, ...history,
 * ...evidence.replay(channelId, authorId)]` and answer ONLY the trigger.
 */
export function inlineHistory(
    fetched,
    triggerId,
    identify = (a) => a.displayName ?? a.username,
) {
    const history = [];
    for (const msg of fetched) {
        if (msg.id === triggerId) continue;
        let content = msg.content;
        const files = [
            ...(msg.attachments?.values?.() ?? msg.attachments ?? []),
        ];
        if (!content && files.length) {
            const names = files.map((a) =>
                a.name?.startsWith("table_")
                    ? "table image"
                    : a.name?.startsWith("equation_")
                      ? "equation image"
                      : a.name,
            );
            content = `[Attached: ${names.join(", ")}]`;
        } else if (!content) content = "[embed]";
        history.push(
            msg.author.bot
                ? { role: "assistant", content }
                : {
                      role: "user",
                      content: `[${identify(msg.author)}]: ${content}`,
                  },
        );
    }
    return history.reverse();
}

/** Inline-mention text: the message, or a placeholder when only media. */
export const inlineText = (content, hasMedia) =>
    content.trim() || (hasMedia ? INLINE_MEDIA_PLACEHOLDER : "");
