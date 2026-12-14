import { describe, expect, it } from "vitest";
import { hideStoredInputs } from "@/utils/execute-generation.ts";

const id = `i_${"ab".repeat(32)}`;
const url = `https://media.pollinations.ai/${id}`;
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("hideStoredInputs", () => {
    it("removes a stored upload's URL from a shared provider error", () => {
        // A provider validation error echoing the request, as Kling's can.
        const body = JSON.stringify({
            detail: [{ loc: ["start_image_url"], input: url }],
            escaped: url.replaceAll("/", "\\/"),
            bare: id,
        });
        const hidden = decode(hideStoredInputs(encode(body)));
        expect(hidden).not.toContain("i_");
        expect(JSON.parse(hidden).detail[0].input).toBe("an uploaded image");
    });

    it("keeps other bodies byte for byte", () => {
        const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
        expect(hideStoredInputs(binary)).toBe(binary);
    });
});
