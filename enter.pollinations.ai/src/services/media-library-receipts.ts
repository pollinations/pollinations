import { WorkerEntrypoint } from "cloudflare:workers";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { requireTinybirdReadToken } from "./tinybird.ts";

type Env = CloudflareBindings & { MEDIA_TINYBIRD_DEPLOYMENT?: string };
const TINYBIRD_READ_TIMEOUT_MS = 10_000;
const TINYBIRD_INGEST_TIMEOUT_MS = 15_000;

// The general analytics client logs parameters, which can include a file URL's ID here.
async function readPipe<T>(
    env: Env,
    pipe: string,
    params: Record<string, string | number | undefined>,
): Promise<T[]> {
    const url = new URL(`/v0/pipes/${pipe}.json`, env.TINYBIRD_INGEST_URL);
    if (env.MEDIA_TINYBIRD_DEPLOYMENT)
        url.searchParams.set("__tb__deployment", env.MEDIA_TINYBIRD_DEPLOYMENT);
    for (const [name, value] of Object.entries(params))
        if (value !== undefined && value !== "")
            url.searchParams.set(name, String(value));
    const response = await fetch(url, {
        headers: { Authorization: `Bearer ${requireTinybirdReadToken(env)}` },
        redirect: "manual",
        signal: AbortSignal.timeout(TINYBIRD_READ_TIMEOUT_MS),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Media library lookup failed (${response.status})`);
    }
    return (await response.json<{ data: T[] }>()).data;
}

/** Internal service binding for Media. File IDs give access to public URLs. */
export class LibraryReceipts extends WorkerEntrypoint<Env> {
    list(
        userId: string,
        appId: string | null,
        options: {
            limit: number;
            id?: string;
            ids?: string[];
            before_time?: number;
            before_id?: string;
            // Part of the model name, and image, video or audio.
            model?: string;
            media_type?: string;
        },
    ) {
        const hasCursor =
            options.before_time !== undefined && !!options.before_id;
        return readPipe<{ id: string; stored_at: string; received_at: number }>(
            this.env,
            "media_library_receipts_api",
            {
                user_id: userId,
                app_id: appId ?? undefined,
                limit: options.limit,
                id: options.id,
                ids: options.ids?.join(","),
                model: options.model,
                media_type: options.media_type,
                before_time: hasCursor ? options.before_time : undefined,
                before_id: hasCursor ? options.before_id : undefined,
            },
        );
    }

    /** When each of these files was last removed from this library. */
    removals(userId: string, appId: string | null, ids: string[]) {
        return readPipe<{ id: string; removed_at: number }>(
            this.env,
            "media_library_removals_api",
            { user_id: userId, app_id: appId ?? undefined, ids: ids.join(",") },
        );
    }

    /** Hides a generated file from the account's library until it is delivered again. */
    async remove(userId: string, appId: string | null, id: string) {
        const url = new URL(
            getTinybirdDatasourceIngestUrl(
                this.env.TINYBIRD_INGEST_URL,
                "media_library_removals",
            ),
        );
        // Confirms the row is stored. Lists reflect it a few seconds later.
        url.searchParams.set("wait", "true");
        if (this.env.MEDIA_TINYBIRD_DEPLOYMENT)
            url.searchParams.set(
                "__tb__min_deployment",
                this.env.MEDIA_TINYBIRD_DEPLOYMENT,
            );
        const removedAt = Math.floor(Date.now() / 1000);
        const response = await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${this.env.TINYBIRD_INGEST_TOKEN}`,
                "Content-Type": "application/x-ndjson",
            },
            body: JSON.stringify({
                user_id: userId,
                app_id: appId ?? "",
                id,
                removed_at: removedAt,
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(TINYBIRD_INGEST_TIMEOUT_MS),
        });
        let result: { successful_rows: number } | undefined;
        if (response.status === 200) {
            result = await response.json<{ successful_rows: number }>();
        } else {
            await response.body?.cancel();
        }
        if (result?.successful_rows !== 1)
            throw new Error(
                `Media library removal failed (${response.status})`,
            );
        // Delivery times are whole seconds. Returning only once this second
        // has passed gives every later delivery a later time, so it shows the
        // file again; deliveries during the call stay hidden.
        const wait = (removedAt + 1) * 1000 - Date.now();
        if (wait > 0) await scheduler.wait(wait);
    }
}
