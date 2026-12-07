import { WorkerEntrypoint } from "cloudflare:workers";
import { getTinybirdDatasourceIngestUrl } from "@shared/events.ts";
import { requireTinybirdReadToken } from "./tinybird.ts";

/** Internal service binding for Media. File IDs give access to public URLs. */
export class LibraryReceipts extends WorkerEntrypoint<
    CloudflareBindings & { MEDIA_TINYBIRD_DEPLOYMENT?: string }
> {
    async list(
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
    ): Promise<{ id: string; stored_at: string; received_at: number }[]> {
        const url = new URL(
            "/v0/pipes/media_library_receipts_api.json",
            this.env.TINYBIRD_INGEST_URL,
        );
        if (this.env.MEDIA_TINYBIRD_DEPLOYMENT)
            url.searchParams.set(
                "__tb__deployment",
                this.env.MEDIA_TINYBIRD_DEPLOYMENT,
            );
        url.searchParams.set("user_id", userId);
        if (appId !== null) url.searchParams.set("app_id", appId);
        url.searchParams.set("limit", String(options.limit));
        if (options.id) url.searchParams.set("id", options.id);
        if (options.ids?.length)
            url.searchParams.set("ids", options.ids.join(","));
        if (options.model) url.searchParams.set("model", options.model);
        if (options.media_type)
            url.searchParams.set("media_type", options.media_type);
        if (options.before_time !== undefined && options.before_id) {
            url.searchParams.set("before_time", String(options.before_time));
            url.searchParams.set("before_id", options.before_id);
        }
        // The general analytics client logs parameters, which can include a file URL's ID here.
        const response = await fetch(url, {
            headers: {
                Authorization: `Bearer ${requireTinybirdReadToken(this.env)}`,
            },
        });
        if (!response.ok)
            throw new Error(`Media library lookup failed (${response.status})`);
        const { data } = await response.json<{
            data: { id: string; stored_at: string; received_at: number }[];
        }>();
        return data;
    }

    /** Hides a generated file from the account's library until it is delivered again. */
    async remove(userId: string, appId: string | null, id: string) {
        const url = new URL(
            getTinybirdDatasourceIngestUrl(
                this.env.TINYBIRD_INGEST_URL,
                "media_library_receipts",
            ),
        );
        // Answer only once the row is readable, so the next list hides it.
        url.searchParams.set("wait", "true");
        if (this.env.MEDIA_TINYBIRD_DEPLOYMENT)
            url.searchParams.set(
                "__tb__min_deployment",
                this.env.MEDIA_TINYBIRD_DEPLOYMENT,
            );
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
                stored_at: "",
                received_at: Math.floor(Date.now() / 1000),
                removed: 1,
            }),
        });
        const result =
            response.status === 200 &&
            (await response.json<{ successful_rows: number }>());
        if (!result || result.successful_rows !== 1)
            throw new Error(
                `Media library removal failed (${response.status})`,
            );
    }
}
