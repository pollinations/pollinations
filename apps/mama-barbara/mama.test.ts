// Run with: node --test mama.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
    canAnswerPermission,
    canSendToGroup,
    hasGroupOwner,
    pendingPermissionReply,
} from "./barbara/telegram/permissions.ts";

process.env.TELEGRAM_BOT_TOKEN = "test-token";
const {
    budgetWarning,
    checkSignIns,
    expiryWarning,
    load,
    onUpdate,
    signInUrl,
} = await import("./mama.ts");

const inDays = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString();

test("warns 2 days before the sign-in ends and when its budget is under a day of rent", () => {
    const signIn = (expiresAt: string | null, pollenBudget: number | null) => ({
        expiresAt,
        pollenBudget,
    });
    assert.equal(expiryWarning(signIn(null, null)), undefined);
    assert.equal(expiryWarning(signIn(inDays(3), null)), undefined);
    assert.match(expiryWarning(signIn(inDays(1.5), null)) ?? "", /expiry/);
    assert.equal(budgetWarning(signIn(null, null), 2), undefined);
    assert.equal(budgetWarning(signIn(null, 5), 2), undefined);
    // No computer running, no rent to run out of.
    assert.equal(budgetWarning(signIn(null, 0), 0), undefined);
    assert.match(
        budgetWarning(signIn(null, 1), 2) ?? "",
        /\$1\.00 left, about 12 hours.*\/signin/,
    );
});

test("checkSignIns sends each warning once, and nothing more when gen fails", async (t) => {
    const owner = {
        key: "sk_owner",
        barbaras: [
            { bot: "running_bot", botId: 1, box: "irunning", created: "" },
            { bot: "deleted_bot", botId: 2, box: "ideleted", created: "" },
        ],
    };
    await load({
        get: async () => ({ 42: owner }),
        put: async () => {},
    } as never);
    // A small box's day of rent is 0.79 credits at these rates.
    let signIn = { expiresAt: inDays(1), pollenBudget: 0.5 };
    let failing = false;
    let boxFails = false;
    const sent: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            const { pathname } = new URL(url);
            if (pathname.endsWith("/sendMessage")) {
                sent.push(JSON.parse(String(init.body)).text);
                return Response.json({ ok: true, result: {} });
            }
            if (failing) return new Response("D1_ERROR", { status: 500 });
            if (boxFails && pathname.startsWith("/alpha/e2b/sandboxes/"))
                return new Response("E2B returned 503", { status: 502 });
            if (pathname === "/account/key") return Response.json(signIn);
            if (pathname === "/alpha/e2b/pricing")
                return Response.json({ vcpuSecond: 3.5e-6, gibSecond: 1.1e-6 });
            if (pathname === "/alpha/e2b/sandboxes/irunning")
                return Response.json({
                    state: "running",
                    cpuCount: 2,
                    memoryMB: 2048,
                });
            return new Response("Sandbox not found", { status: 404 });
        },
    );

    // A box that doesn't answer holds back only the budget warning.
    boxFails = true;
    await checkSignIns();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /clear the expiry/);
    boxFails = false;
    await checkSignIns();
    assert.equal(sent.length, 2);
    assert.match(sent[1], /\$0\.50 left, about 15 hours/);

    // Neither goes again, nor after failed reads.
    await checkSignIns();
    boxFails = true;
    await checkSignIns();
    boxFails = false;
    failing = true;
    await checkSignIns();
    failing = false;
    await checkSignIns();
    assert.equal(sent.length, 2);

    // Signed in again without an expiry, which later comes back.
    signIn = { expiresAt: null, pollenBudget: 0.5 };
    await checkSignIns();
    signIn = { expiresAt: inDays(1), pollenBudget: 0.5 };
    await checkSignIns();
    assert.equal(sent.length, 3);
    assert.match(sent[2], /clear the expiry/);
});

test("Delete her removes a Barbara whose key the sign-in may not revoke", async (t) => {
    const owner = {
        key: "sk_owner",
        barbaras: [{ bot: "old_bot", botId: 1, box: "iold", created: "" }],
    };
    let saves = 0;
    await load({
        get: async () => ({ 42: owner }),
        put: async () => {
            saves++;
        },
    } as never);
    let revoke = new Response("Enter is down", { status: 500 });
    const shown: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            const { pathname } = new URL(url);
            if (pathname.endsWith("/answerCallbackQuery"))
                return Response.json({ ok: true, result: true });
            if (
                pathname.endsWith("/editMessageText") ||
                pathname.endsWith("/sendMessage")
            ) {
                shown.push(JSON.parse(String(init.body)).text);
                return Response.json({ ok: true, result: {} });
            }
            if (pathname === "/account/keys")
                return Response.json({
                    data: [{ id: "k1", name: "polli-sandbox-iold" }],
                });
            if (pathname === "/account/keys/k1") return revoke.clone();
            // Her box is already gone.
            return new Response("Sandbox not found", { status: 404 });
        },
    );
    const tapDelete = () =>
        onUpdate({
            update_id: 1,
            callback_query: {
                id: "q",
                from: { id: 42, first_name: "Owner" },
                data: "deleted:1",
                message: { message_id: 7 },
            },
        });

    // Any other failure keeps her listed, so the owner can try again.
    await tapDelete();
    assert.match(shown[0], /That didn't work: 500/);
    assert.equal(owner.barbaras.length, 1);
    assert.equal(saves, 0);

    revoke = new Response("An API key can only edit or revoke keys…", {
        status: 403,
    });
    await tapDelete();
    assert.match(
        shown[1],
        /@old_bot is deleted\. I couldn't revoke her key polli-sandbox-iold; revoke it at https:\/\/enter\.pollinations\.ai\/keys\./,
    );
    assert.equal(owner.barbaras.length, 0);
    assert.equal(saves, 1);
});

test("the sign-in link fills in a $10 budget and keeps the code a string", () => {
    const url = new URL(signInUrl("2E345678"));
    assert.equal(url.pathname, "/authorize");
    // The consent page reads each search value as JSON when it can.
    const search = Object.fromEntries(
        [...url.searchParams].map(([k, v]) => {
            try {
                return [k, JSON.parse(v)];
            } catch {
                return [k, v];
            }
        }),
    );
    assert.deepEqual(search, {
        user_code: "2E345678",
        scope: "generate profile usage machines keys",
        budget: 10,
    });
});

test("a new Barbara gets what the sign-in has left after a day of rent", async (t) => {
    const owner = { key: "sk_owner", barbaras: [] as unknown[] };
    await load({
        get: async () => ({ 42: owner }),
        put: async () => {},
    } as never);
    let signIn = { expiresAt: null, pollenBudget: 5 as number | null };
    const sent: string[] = [];
    const calls: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit = {}) => {
            const { pathname } = new URL(url);
            calls.push(
                `${init.method ?? "GET"} ${pathname} ${init.body ?? ""}`,
            );
            if (pathname.endsWith("/sendMessage")) {
                sent.push(JSON.parse(String(init.body)).text);
                return Response.json({ ok: true, result: {} });
            }
            if (pathname.startsWith("/bot"))
                return Response.json({ ok: true, result: "bot-token" });
            if (pathname === "/account/key") return Response.json(signIn);
            // The large box's day of rent is 1.97 credits at these rates.
            if (pathname === "/alpha/e2b/pricing")
                return Response.json({
                    vcpuSecond: 3.5e-6,
                    gibSecond: 1.1e-6,
                    templates: {
                        "pollinations-large": { cpuCount: 4, memoryMB: 8192 },
                    },
                });
            if (pathname === "/alpha/e2b/sandboxes")
                return Response.json({ sandboxID: "inew" });
            if (pathname === "/account/keys")
                return Response.json({
                    data: [{ id: "k1", name: "polli-sandbox-inew" }],
                });
            // Enter takes her key's budget out of the sign-in's up front.
            if (pathname === "/account/keys/k1") {
                const { pollenBudget } = JSON.parse(String(init.body));
                return signIn.pollenBudget !== null &&
                    pollenBudget > signIn.pollenBudget - 0.02
                    ? new Response("over budget", { status: 403 })
                    : Response.json({});
            }
            // Her box's envd: setting her up stops here.
            return new Response("unreachable", { status: 502 });
        },
    );
    let botId = 9;
    const newBot = () =>
        onUpdate({
            update_id: 1,
            managed_bot: {
                user: { id: 42, first_name: "Owner" },
                bot: {
                    id: botId++,
                    first_name: "Barbara",
                    username: "new_bot",
                },
            },
        });

    // A day of rent plus $1 for her is the least that starts her box.
    for (const pollenBudget of [0, 1.5, 2.9]) {
        signIn = { expiresAt: null, pollenBudget };
        await newBot();
        assert.match(
            sent.at(-1) ?? "",
            /costs about \$2\.0 a day, and she needs at least \$1 on top.*Send \/signin and raise or clear the budget/,
        );
        assert.ok(
            sent.at(-1)?.includes(`has $${pollenBudget.toFixed(2)} left`),
        );
    }
    assert.ok(!calls.some((call) => call.startsWith("POST /alpha/e2b")));

    // The $10 the sign-in page starts with sets her up with what's left
    // after a day of rent.
    signIn = { expiresAt: null, pollenBudget: 10 };
    await newBot();
    assert.ok(calls.includes('PATCH /account/keys/k1 {"pollenBudget":8}'));
    calls.length = 0;

    // Signed in without a budget: her box is made and its key gets hers.
    signIn = { expiresAt: null, pollenBudget: null };
    await newBot();
    assert.ok(
        calls.some((call) => call.startsWith("POST /alpha/e2b/sandboxes")),
    );
    assert.ok(calls.includes('PATCH /account/keys/k1 {"pollenBudget":10}'));
});

test("Telegram permissions require an enabled, allowlisted DM from the sender", () => {
    const access = { dmPolicy: "allowlist", allowFrom: ["42"] };
    const dm = { type: "private", id: 42 };
    assert.ok(canAnswerPermission(access, dm, 42));
    assert.ok(
        !canAnswerPermission({ ...access, dmPolicy: "disabled" }, dm, 42),
    );
    assert.ok(!canAnswerPermission({ ...access, allowFrom: [] }, dm, 42));
    assert.ok(!canAnswerPermission(access, undefined, 42));
    assert.ok(!canAnswerPermission(access, { ...dm, id: 43 }, 42));
    for (const type of ["group", "supergroup"]) {
        assert.ok(!canAnswerPermission(access, { type, id: -1 }, 42));
    }
});

test("ordinary Telegram messages are not consumed as permission replies", () => {
    const pending = new Map([["abcde", {}]]);
    assert.equal(pendingPermissionReply("no sorry", pending), null);
    assert.deepEqual(pendingPermissionReply("yes ABCDE", pending), {
        request_id: "abcde",
        behavior: "allow",
    });
    pending.clear();
    assert.equal(pendingPermissionReply("yes ABCDE", pending), null);
});

test("group delivery requires a fresh confirmed owner even after a successful lookup", async () => {
    const owners = new Set(["42"]);
    let status = "member";
    const lookup = async () => ({ status });
    assert.ok(await hasGroupOwner(owners, lookup));
    status = "left";
    assert.ok(!(await hasGroupOwner(owners, lookup)));
    assert.ok(
        !(await hasGroupOwner(owners, async () => {
            throw new Error("offline");
        })),
    );
    assert.ok(
        await hasGroupOwner(owners, async () => ({
            status: "restricted",
            is_member: true,
        })),
    );
    assert.ok(
        !(await hasGroupOwner(owners, async () => ({
            status: "restricted",
            is_member: false,
        }))),
    );
});

test("group policies can only narrow the global sender list", () => {
    const owners = new Set(["42"]);
    const access = {
        dmPolicy: "allowlist",
        allowFrom: ["7"],
        groups: {
            "-2": { allowFrom: [] },
            "-3": { allowFrom: ["8", "42"] },
        },
    };
    for (const group of ["-1", "-2", "-3"]) {
        assert.ok(canSendToGroup(access, owners, group, "42"));
        assert.ok(!canSendToGroup(access, owners, group, "8"));
        assert.ok(!canSendToGroup(access, owners, group, ""));
        assert.ok(
            !canSendToGroup(
                { ...access, dmPolicy: "disabled" },
                owners,
                group,
                "42",
            ),
        );
    }
    assert.ok(canSendToGroup(access, owners, "-1", "7"));
    assert.ok(canSendToGroup(access, owners, "-2", "7"));
    assert.ok(!canSendToGroup(access, owners, "-3", "7"));
    assert.ok(!canSendToGroup(access, new Set(), "-1", "7"));
});
