import assert from "node:assert/strict";
import test from "node:test";
import { parseFeed } from "./tools/feeds.js";

test("feed_read falls back to updated when published is empty", () => {
    const atom = parseFeed(
        "<feed xmlns='http://www.w3.org/2005/Atom'><title>Atom</title><entry><title>E</title><published/><updated>2026-12-01T00:00:00Z</updated></entry></feed>",
        "https://example.com/feed",
        10,
    );
    assert.equal(atom.entries[0].published, "2026-12-01T00:00:00Z");

    // A nonblank publication date still wins over the update date.
    const both = parseFeed(
        "<feed xmlns='http://www.w3.org/2005/Atom'><title>Atom</title><entry><title>E</title><published>2026-11-01T00:00:00Z</published><updated>2026-12-01T00:00:00Z</updated></entry></feed>",
        "https://example.com/feed",
        10,
    );
    assert.equal(both.entries[0].published, "2026-11-01T00:00:00Z");
});
