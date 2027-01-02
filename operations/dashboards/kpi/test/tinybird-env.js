import { createTinybirdQueue } from "../worker/tinybird-queue.ts";

export function tinybirdEnv(weeks) {
    const env = {
        TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
        TINYBIRD_READ_TOKEN: "test-only-token",
        KPI_FINISHED_WEEKS: weeks,
    };
    const queue = createTinybirdQueue(env);
    return { ...env, KPI_TINYBIRD_QUEUE: { getByName: () => queue } };
}
