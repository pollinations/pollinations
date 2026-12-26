import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { alertReversedRefund } from "@/services/account-notices.ts";
import { processAutoTopUpForUser } from "@/utils/stripe-billing/auto-top-up.ts";
import { test } from "./fixtures.ts";

type SentEmail = {
    to: string;
    subject: string;
    text: string;
    html: string;
    headers: Record<string, string>;
};

function withOutbox() {
    const sent: SentEmail[] = [];
    const notifyEnv = {
        ...env,
        EMAIL: {
            send: async (message: SentEmail) => {
                sent.push(message);
                return { messageId: crypto.randomUUID() };
            },
        },
    } as unknown as CloudflareBindings;
    return { sent, notifyEnv };
}

async function addUser(
    id: string,
    fields: {
        packBalance: number;
        lastPackPollen?: number;
        autoTopUp?: boolean;
    },
) {
    await env.DB.prepare(
        `INSERT INTO user (id, name, email, pack_balance, last_pack_pollen, auto_top_up_enabled, auto_top_up_amount_usd)
        VALUES (?, ?, ?, ?, ?, ?, 10)`,
    )
        .bind(
            id,
            id,
            `${id}@example.com`,
            fields.packBalance,
            fields.lastPackPollen ?? null,
            fields.autoTopUp ? 1 : 0,
        )
        .run();
}

const notifiedAt = async (userId: string) =>
    (
        await env.DB.prepare(
            "SELECT low_balance_notified_at AS at FROM user WHERE id = ?",
        )
            .bind(userId)
            .first<{ at: number | null }>()
    )?.at;

const unsubscribedAt = async (userId: string) =>
    (
        await env.DB.prepare(
            "SELECT email_unsubscribed_at AS at FROM user WHERE id = ?",
        )
            .bind(userId)
            .first<{ at: number | null }>()
    )?.at;

test("billing gets one review email only for a refund already debited, retrying mail failure", async () => {
    const { sent, notifyEnv } = withOutbox();
    await addUser("refunded", { packBalance: -3 });
    await env.DB.prepare(
        `INSERT INTO stripe_checkout_credits
         (session_id, event_id, event_type, user_id, pollen_credited, refund_id)
         VALUES ('cs_review', 'evt_purchase', 'checkout.session.completed', 'refunded', 10, 're_review')`,
    ).run();
    const refund = {
        id: "re_review",
        amount: 1278,
        currency: "usd",
        status: "failed",
    };
    await alertReversedRefund(notifyEnv, { ...refund, id: "re_other" });
    await alertReversedRefund(notifyEnv, { ...refund, status: "pending" });
    expect(sent).toHaveLength(0);
    const unavailable = {
        ...notifyEnv,
        EMAIL: {
            send: async () => {
                throw new Error("mail unavailable");
            },
        },
    } as unknown as CloudflareBindings;
    await expect(alertReversedRefund(unavailable, refund)).rejects.toThrow(
        "mail unavailable",
    );
    await Promise.all([
        alertReversedRefund(notifyEnv, { ...refund, status: "canceled" }),
        alertReversedRefund(notifyEnv, { ...refund, status: "canceled" }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("billing@pollinations.ai");
    expect(sent[0].subject).toContain("re_review");
    expect(sent[0].text).toContain("canceled");
    expect(sent[0].text).toContain("cs_review");
    expect(sent[0].text).toContain("$12.78");
    expect(sent[0].text).toContain("$10");
    expect(
        await env.DB.prepare(
            "SELECT pack_balance FROM user WHERE id = 'refunded'",
        ).first("pack_balance"),
    ).toBe(-3);
});

test("running-low email goes out once per pack below 20% of the last pack", async () => {
    const { sent, notifyEnv } = withOutbox();
    // Last pack of $20, so the threshold is 4.
    await addUser("low", { packBalance: 3.999, lastPackPollen: 20 });
    await addUser("healthy", { packBalance: 6, lastPackPollen: 20 });
    // Never bought a pack, so there is no threshold.
    await addUser("nopack", { packBalance: 3 });

    for (const id of ["low", "low", "healthy", "nopack"]) {
        expect(await processAutoTopUpForUser(notifyEnv, id)).toEqual({
            status: "skipped",
            reason: "auto top-up disabled",
        });
    }
    expect(sent.map((email) => email.to)).toEqual(["low@example.com"]);
    expect(sent[0].subject).toBe("Your paid balance is running low");
    expect(sent[0].text).toMatch(/^💳 \$3\.99 left\n/);
    expect(sent[0].text).toContain("\n-- \n");
    expect(sent[0].html).toContain("turn on <strong>auto top-up</strong>");
    expect(sent[0].text).toContain("turn on auto top-up to refill");
    expect(sent[0].html).toMatch(
        /\/email\/card\.png"[^>]*>\$3\.99 <span[^>]*>left<\/span>/,
    );

    // Crediting the next pack clears the marker, which re-arms the email.
    await env.DB.prepare(
        "UPDATE user SET low_balance_notified_at = NULL WHERE id = 'low'",
    ).run();
    await processAutoTopUpForUser(notifyEnv, "low");
    expect(sent).toHaveLength(2);
});

test("auto top-up failed emails once per failure", async () => {
    const { sent, notifyEnv } = withOutbox();
    // No Stripe customer: the trigger turns auto top-up off before any charge.
    await addUser("nocard", { packBalance: 0.0027, autoTopUp: true });

    expect(await processAutoTopUpForUser(notifyEnv, "nocard")).toEqual({
        status: "skipped",
        reason: "missing Stripe customer",
    });
    expect(await processAutoTopUpForUser(notifyEnv, "nocard")).toEqual({
        status: "skipped",
        reason: "auto top-up disabled",
    });
    expect(sent.map((email) => email.subject)).toEqual(["Auto top-up failed"]);
    expect(sent[0].text).toContain("💳 less than $0.01 left");
    expect(sent[0].text).toContain("for your $10 auto top-up");
    const billingUrl = new URL("/pollen#billing", env.BETTER_AUTH_URL).href;
    expect(sent[0].text).toContain(`Manage billing: ${billingUrl}`);
    expect(sent[0].html).toContain(`href="${billingUrl}"`);
    // The reason comes before the balance.
    expect(sent[0].html.indexOf("for your $10")).toBeLessThan(
        sent[0].html.indexOf("left</span>"),
    );

    // The user turns it back on, and it fails again the same day.
    await env.DB.prepare(
        "UPDATE user SET auto_top_up_enabled = 1 WHERE id = 'nocard'",
    ).run();
    await processAutoTopUpForUser(notifyEnv, "nocard");
    expect(sent.map((email) => email.subject)).toEqual([
        "Auto top-up failed",
        "Auto top-up failed",
    ]);
    // It doesn't use up the running-low email.
    expect(await notifiedAt("nocard")).toBeNull();
});

test("the unsubscribe link stops every email", async () => {
    const { sent, notifyEnv } = withOutbox();
    await addUser("leaver", { packBalance: 3, lastPackPollen: 20 });
    await processAutoTopUpForUser(notifyEnv, "leaver");
    expect(sent[0].headers["List-Unsubscribe-Post"]).toBe(
        "List-Unsubscribe=One-Click",
    );
    const link = sent[0].headers["List-Unsubscribe"].slice(1, -1);
    expect(sent[0].text).toContain(link);

    const forged = new URL(link);
    forged.searchParams.set("u", "healthy");
    expect((await SELF.fetch(forged, { method: "POST" })).status).toBe(400);

    // Opening the link only asks, so mail scanners can't unsubscribe anyone.
    expect(await (await SELF.fetch(link)).text()).toContain(
        '<form method="post">',
    );
    expect(await unsubscribedAt("leaver")).toBeNull();
    // A mail client's one-click unsubscribe posts this body to the link.
    const unsubscribed = await SELF.fetch(link, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
    });
    expect(unsubscribed.status).toBe(200);
    expect(await unsubscribedAt("leaver")).not.toBeNull();

    await env.DB.prepare(
        "UPDATE user SET low_balance_notified_at = NULL WHERE id = 'leaver'",
    ).run();
    await processAutoTopUpForUser(notifyEnv, "leaver");
    // Auto top-up still switches off, but without an email.
    await env.DB.prepare(
        "UPDATE user SET auto_top_up_enabled = 1 WHERE id = 'leaver'",
    ).run();
    expect(await processAutoTopUpForUser(notifyEnv, "leaver")).toEqual({
        status: "skipped",
        reason: "missing Stripe customer",
    });
    expect(sent).toHaveLength(1);
});
