import { DurableObject } from "cloudflare:workers";

const WINDOW_MS = 10_000;
const GLOBAL_LIMIT = 20;
const CALLER_LIMIT = 10;

/** One object for key creation only, shared by every Enter location. */
export class KeyCreationGate extends DurableObject<unknown> {
    constructor(ctx: DurableObjectState, env: unknown) {
        super(ctx, env);
        this.ctx.storage.sql.exec(
            "CREATE TABLE IF NOT EXISTS admissions (started_at INTEGER NOT NULL, caller TEXT NOT NULL)",
        );
    }

    admit(caller: string): boolean {
        const now = Date.now();
        const { sql } = this.ctx.storage;
        return this.ctx.storage.transactionSync(() => {
            const counts = sql
                .exec<{ total: number; caller_count: number }>(
                    "SELECT count(*) AS total, count(CASE WHEN caller = ? THEN 1 END) AS caller_count FROM admissions WHERE started_at > ?",
                    caller,
                    now - WINDOW_MS,
                )
                .one();
            if (
                counts.total >= GLOBAL_LIMIT ||
                counts.caller_count >= CALLER_LIMIT
            ) {
                return false;
            }
            sql.exec(
                "DELETE FROM admissions WHERE started_at <= ?",
                now - WINDOW_MS,
            );
            sql.exec("INSERT INTO admissions VALUES (?, ?)", now, caller);
            return true;
        });
    }
}
