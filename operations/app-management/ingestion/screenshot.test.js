const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const test = require("node:test");
const sharp = require("sharp");
const {
    downloadScreenshot,
    screenshotErrors,
    toCatalogWebp,
} = require("./screenshot.js");

const RULES = "it must be PNG, JPEG, or WebP, at most 5 MB.";

function image(width, height, format = "png") {
    return sharp({
        create: { width, height, channels: 3, background: "#336699" },
    })
        .toFormat(format)
        .toBuffer();
}

test("accepts 16:9 screenshots in supported formats", async () => {
    assert.deepEqual(await screenshotErrors(await image(1920, 1080)), []);
    assert.deepEqual(
        await screenshotErrors(await image(1366, 768, "jpeg")),
        [],
    );
    assert.deepEqual(
        await screenshotErrors(await image(2560, 1440, "webp")),
        [],
    );
});

test("accepts other ratios and lower resolutions", async () => {
    for (const [width, height] of [
        [1080, 1920],
        [1280, 800],
        [960, 540],
        [338, 338],
    ]) {
        const source = await image(width, height);
        assert.deepEqual(await screenshotErrors(source), []);
        const output = await sharp(await toCatalogWebp(source)).metadata();
        assert.equal(output.width, 1280);
        assert.equal(output.height, 720);
    }
});

test("rejects invalid images, unsupported formats and oversized files", async () => {
    assert.deepEqual(await screenshotErrors(await image(1920, 1080, "gif")), [
        `Screenshot is gif; ${RULES}`,
    ]);
    assert.deepEqual(await screenshotErrors(Buffer.from("not an image")), [
        `Screenshot is not a readable image; ${RULES}`,
    ]);
    assert.deepEqual(await screenshotErrors(Buffer.alloc(6 * 1024 * 1024)), [
        `Screenshot is 6.0 MB; ${RULES}`,
    ]);
});

test("converts screenshots to 1280×720 WebP", async () => {
    const { format, width, height } = await sharp(
        await toCatalogWebp(await image(2560, 1440)),
    ).metadata();
    assert.deepEqual(
        { format, width, height },
        {
            format: "webp",
            width: 1280,
            height: 720,
        },
    );
});

test("screenshot downloads stop above 5 MiB and accept the boundary", async (t) => {
    const limit = 5 * 1024 * 1024;
    for (const size of [limit, limit + 1]) {
        const url = URL.createObjectURL(new Blob([Buffer.alloc(size)]));
        t.after(() => URL.revokeObjectURL(url));
        if (size === limit)
            assert.equal((await downloadScreenshot(url)).length, limit);
        else await assert.rejects(downloadScreenshot(url), /at most 5 MB/);
    }
});

test("screenshot downloads try again after a rate limit", async (t) => {
    const picture = await image(1280, 720);
    let requests = 0;
    const server = createServer((_request, response) => {
        requests += 1;
        response.statusCode = requests === 1 ? 429 : 200;
        response.end(requests === 1 ? "" : picture);
    }).listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/`;
    assert.deepEqual(await downloadScreenshot(url, [1]), picture);
    assert.equal(requests, 2);
});
