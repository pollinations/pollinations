// Telegram posts each update here. One Durable Object, "mama", holds every
// user and does the work: a request returns at once, and setup and sign-in
// keep running in the object for up to 15 minutes.
import { DurableObject } from "cloudflare:workers";
import { secretEqual } from "../../shared/secret-equal.ts";
import {
    checkSignIns,
    load,
    onUpdate,
    type Update,
    webhookSecret,
} from "./mama.ts";

type Env = { MAMA: DurableObjectNamespace<Mama> };

const HOUR_MS = 3_600_000;
const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

async function readBoundedText(
    request: Request,
    maxBytes: number,
): Promise<string | null> {
    if (!request.body) return "";
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return new TextDecoder().decode(Buffer.concat(chunks, total));
}

export class Mama extends DurableObject<Env> {
    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        ctx.blockConcurrencyWhile(async () => {
            await load(ctx.storage);
            // Her timer, armed once and then by each alarm.
            if ((await ctx.storage.getAlarm()) === null)
                await ctx.storage.setAlarm(Date.now() + HOUR_MS);
        });
    }

    update(update: Update) {
        this.ctx.waitUntil(onUpdate(update));
    }

    async alarm() {
        await this.ctx.storage.setAlarm(Date.now() + HOUR_MS);
        await checkSignIns();
    }
}

export default {
    async fetch(request: Request, env: Env) {
        const provided = request.headers.get("x-telegram-bot-api-secret-token");
        const expected = await webhookSecret();
        if (
            request.method !== "POST" ||
            !provided ||
            !secretEqual(provided, expected)
        ) {
            return new Response("Not found", { status: 404 });
        }
        const raw = await readBoundedText(request, MAX_WEBHOOK_BODY_BYTES);
        if (raw === null) {
            return new Response("Payload too large", { status: 413 });
        }
        let update: Update;
        try {
            update = JSON.parse(raw) as Update;
        } catch {
            return new Response("Invalid JSON", { status: 400 });
        }
        await env.MAMA.getByName("mama").update(update);
        return new Response("ok");
    },
};
