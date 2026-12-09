import assert from "node:assert/strict";
import test from "node:test";
import { hourlyLimit } from "./rate-limit.js";

test("caps one id at the limit inside any rolling hour", () => {
    let now = 0;
    const allowed = hourlyLimit(10, () => now);
    for (let i = 0; i < 10; i += 1) assert.equal(allowed("u"), true);
    assert.equal(allowed("u"), false);
    // An hour later the window has rolled over.
    now = 3_600_001;
    assert.equal(allowed("u"), true);
});

test("keeps ids independent", () => {
    const allowed = hourlyLimit(10);
    for (let i = 0; i < 10; i += 1) assert.equal(allowed("a"), true);
    assert.equal(allowed("a"), false);
    assert.equal(allowed("b"), true);
});
