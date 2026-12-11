import assert from "node:assert/strict";
import test from "node:test";
import { systemMessages } from "./prompts.js";

const message = { id: "1", author: { id: "2" } };
const turn = (location) =>
    systemMessages({ role: "member", message, location });

test("the prompt carries the platform reference and names the scrape tools", () => {
    const [main] = turn({});
    assert.match(main.content, /\?key=/);
    assert.match(main.content, /\/3d\/models/);
    assert.match(main.content, /reliability=all/);
    assert.match(main.content, /fetch_file/);
    assert.match(main.content, /parse_file/);
    assert.match(main.content, /LLM Tool Complexity/);
    assert.match(
        main.content,
        /does not authorize delivering application source/,
    );
});

test("the location block appears only when every id is a positive integer", () => {
    assert.equal(turn({ channelId: "5", threadId: "7" }).length, 3);
    assert.equal(turn({ channelId: "5", threadId: "abc" }).length, 2);
    assert.equal(turn({ channelId: "0" }).length, 2);
    assert.equal(turn({}).length, 2);
});

test("GitHub writes go through the bot's tools; the hosted GitHub tools only read", () => {
    const [main] = turn({});
    assert.match(main.content, /GitHub writes .*→ only `github_issue`/);
    assert.match(main.content, /hosted GitHub tools are read-only/);
    assert.match(main.content, /typical, not limits/);
});
