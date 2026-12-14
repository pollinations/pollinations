import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { unzip } from "./stems.ts";

function buildZip(
    entries: { name: string; data: Buffer; deflate?: boolean }[],
): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;

    for (const e of entries) {
        const nameBuf = Buffer.from(e.name, "utf8");
        const payload = e.deflate ? deflateRawSync(e.data) : e.data;
        const method = e.deflate ? 8 : 0;

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(payload.length, 20);
        central.writeUInt32LE(e.data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        locals.push(local, payload);
        centrals.push(central);
        offset += local.length + payload.length;
    }

    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, centralBuf, eocd]);
}

describe("stems unzip bounds and filename safety", () => {
    it("extracts valid stored and deflated entries within bounds", () => {
        const zip = buildZip([
            { name: "vocals.mp3", data: Buffer.from("abc"), deflate: true },
        ]);
        const files = unzip(zip, { maxEntryBytes: 1024, maxTotalBytes: 2048 });
        expect(files).toHaveLength(1);
        expect(files[0].name).toBe("vocals.mp3");
        expect(files[0].data.toString()).toBe("abc");
    });

    it("rejects deflated entries exceeding maxEntryBytes (ZIP bomb protection)", () => {
        const zip = buildZip([
            {
                name: "bomb.mp3",
                data: Buffer.alloc(64 * 1024, 0x41),
                deflate: true,
            },
        ]);
        expect(() =>
            unzip(zip, { maxEntryBytes: 1024, maxTotalBytes: 4096 }),
        ).toThrow();
    });

    it("rejects dot-segment traversal filenames like foo/..", () => {
        const zip = buildZip([{ name: "foo/..", data: Buffer.from("bad") }]);
        expect(() => unzip(zip)).toThrow();
    });

    it("rejects truncated/out-of-bounds central directory offsets", () => {
        const bad = Buffer.from([
            0x50,
            0x4b,
            0x05,
            0x06,
            ...new Array(18).fill(0xff),
        ]);
        expect(() => unzip(bad)).toThrow();
    });
});
