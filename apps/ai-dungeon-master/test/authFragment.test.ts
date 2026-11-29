import assert from "node:assert/strict";
import { test } from "node:test";
import {
    AUTH_STATE_STORAGE_KEY,
    beginAuthState,
    consumeFragmentKey,
} from "../src/hooks/authFragment.ts";

const memoryStore = () => {
    const values = new Map<string, string>();
    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
            values.set(key, value);
        },
        removeItem: (key: string) => {
            values.delete(key);
        },
    } as unknown as Storage;
};

test("accepts a key that carries the state this tab started", () => {
    const store = memoryStore();
    const state = beginAuthState(store);
    assert.equal(
        consumeFragmentKey(`#api_key=sk_mine&state=${state}`, store),
        "sk_mine",
    );
});

test("refuses a key with no state (a link with #api_key=sk_attacker)", () => {
    const store = memoryStore();
    assert.equal(consumeFragmentKey("#api_key=sk_attacker", store), null);
});

test("refuses a key with a state this tab did not start", () => {
    const store = memoryStore();
    beginAuthState(store);
    assert.equal(
        consumeFragmentKey("#api_key=sk_attacker&state=forged", store),
        null,
    );
});

test("refuses when no consent round-trip is pending", () => {
    const store = memoryStore();
    assert.equal(
        consumeFragmentKey("#api_key=sk_attacker&state=forged", store),
        null,
    );
});

test("consumes the pending state so it cannot be replayed", () => {
    const store = memoryStore();
    const state = beginAuthState(store);
    assert.equal(
        consumeFragmentKey(`#api_key=sk_mine&state=${state}`, store),
        "sk_mine",
    );
    assert.equal(
        consumeFragmentKey(`#api_key=sk_mine&state=${state}`, store),
        null,
    );
    assert.equal(store.getItem(AUTH_STATE_STORAGE_KEY), null);
});
