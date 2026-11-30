import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import migration from "../drizzle/0085_user_pack_purchase.sql?raw";

it("classifies credited pack buyers independently of balance and legacy tier", async () => {
    const db = env.DB;
    const buyers = ["checkout", "auto", "polar", "x402"];
    const others = ["balance-only", "failed", "pending", "uncredited"];
    for (const id of [...buyers, ...others]) {
        await db
            .prepare(
                "INSERT INTO user (id, name, email, tier, pack_balance) VALUES (?, ?, ?, 'spore', ?)",
            )
            .bind(id, id, `${id}@example.test`, id === "balance-only" ? 20 : 0)
            .run();
    }
    await db.batch([
        db.prepare(
            "INSERT INTO stripe_checkout_credits (session_id, event_id, event_type, user_id, pollen_credited) VALUES ('session','event','checkout.session.completed','checkout',10)",
        ),
        db.prepare(
            "INSERT INTO stripe_auto_top_up_attempt (id, user_id, amount_usd, status) VALUES ('a','auto',10,'paid'),('b','failed',10,'failed'),('c','pending',10,'pending')",
        ),
        db.prepare(
            "INSERT INTO polar_checkout_credits (order_id,event_id,event_type,user_id,pollen_credited,polar_created_at) VALUES ('order','event','order.paid','polar',10,1)",
        ),
        db.prepare(
            "INSERT INTO apikey (id,key,user_id,created_at,updated_at) VALUES ('key1','key1','x402',1,1),('key2','key2','uncredited',1,1)",
        ),
        db.prepare(
            "INSERT INTO x402_key_purchase (payment_id,user_id,key_id,pack_key,encrypted_key,created_at,credited_at) VALUES ('pay1','x402','key1','p2','test',1,1),('pay2','uncredited','key2','p2','test',1,NULL)",
        ),
    ]);
    // The test database already applied the schema. Replay the data migration
    // against purchases made before the flag existed.
    const [, backfill] = migration.split("--> statement-breakpoint");
    await db.prepare(backfill).run();
    const result = await db
        .prepare("SELECT id FROM user WHERE has_purchased_pack = 1 ORDER BY id")
        .all<{ id: string }>();
    expect(result.results.map((row) => row.id)).toEqual(buyers.sort());
});
