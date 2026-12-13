import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    isAuthorizedPermissionSender,
    parseAuthorizedPermissionReply,
} from "./permission-reply.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

test("rejects text permission replies from non-allowlisted group members", () => {
    const decision = parseAuthorizedPermissionReply({
        text: "yes abcde",
        chatType: "group",
        senderId: "222",
        allowFrom: ["111"],
        injectTmux: false,
    });
    assert.equal(decision, null);
});

test("rejects text permission replies in group or supergroup even from allowlisted users", () => {
    for (const chatType of ["group", "supergroup", "channel", undefined]) {
        const decision = parseAuthorizedPermissionReply({
            text: "yes abcde",
            chatType,
            senderId: "111",
            allowFrom: ["111"],
            injectTmux: false,
        });
        assert.equal(
            decision,
            null,
            `expected null for chatType=${String(chatType)}`,
        );
    }
});

test("rejects text permission replies from non-allowlisted DM senders", () => {
    const decision = parseAuthorizedPermissionReply({
        text: "no abcde",
        chatType: "private",
        senderId: "222",
        allowFrom: ["111"],
        injectTmux: false,
    });
    assert.equal(decision, null);
});

test("rejects text permission replies when BARBARA_INJECT=tmux is active", () => {
    const decision = parseAuthorizedPermissionReply({
        text: "yes abcde",
        chatType: "private",
        senderId: "111",
        allowFrom: ["111"],
        injectTmux: true,
    });
    assert.equal(decision, null);
});

test("accepts allow and deny text permission replies from allowlisted DM senders", () => {
    assert.deepEqual(
        parseAuthorizedPermissionReply({
            text: "  YES AbCdE ",
            chatType: "private",
            senderId: "111",
            allowFrom: ["111"],
            injectTmux: false,
        }),
        { request_id: "abcde", behavior: "allow" },
    );

    assert.deepEqual(
        parseAuthorizedPermissionReply({
            text: "n fghij",
            chatType: "private",
            senderId: "111",
            allowFrom: ["111"],
            injectTmux: false,
        }),
        { request_id: "fghij", behavior: "deny" },
    );
});

test("isAuthorizedPermissionSender enforces private chat and allowFrom for button callbacks", () => {
    assert.equal(
        isAuthorizedPermissionSender({
            chatType: "private",
            senderId: "111",
            allowFrom: ["111"],
        }),
        true,
    );
    assert.equal(
        isAuthorizedPermissionSender({
            chatType: "group",
            senderId: "111",
            allowFrom: ["111"],
        }),
        false,
    );
    assert.equal(
        isAuthorizedPermissionSender({
            chatType: "private",
            senderId: "222",
            allowFrom: ["111"],
        }),
        false,
    );
});

test("server.ts delegates permission authorization to permission-reply helper", () => {
    const src = readFileSync(join(__dirname, "server.ts"), "utf8");
    assert.match(src, /parseAuthorizedPermissionReply/);
    assert.match(src, /isAuthorizedPermissionSender/);
    assert.doesNotMatch(src, /PERMISSION_REPLY_RE\.exec\(text\)/);
});
