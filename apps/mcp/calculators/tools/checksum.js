import { z } from "zod";

// Keyless checksum suggested in the #19450 review. It is not a cryptographic
// hash, so it takes no key and reveals nothing a caller did not already send.
const text = z
    .string()
    .min(1)
    .max(8000)
    .refine((value) => [...value].length <= 4000, "Maximum 4000 code points");

// Both polynomials are used reflected, which is why the constants look bit-reversed
// against their names: IEEE 0x04C11DB7 becomes 0xEDB88320 (zip, PNG, gzip) and
// Castagnoli's 0x1EDC6F41 becomes 0x82F63B78 (ext4, iSCSI, SSE4.2). Getting the
// reflection wrong still yields plausible output, so the check values are pinned in tests.
const POLYNOMIALS = { crc32: 0xedb88320, crc32c: 0x82f63b78 };
const TABLES = Object.fromEntries(
    Object.entries(POLYNOMIALS).map(([name, polynomial]) => [
        name,
        Array.from({ length: 256 }, (_, index) => {
            let value = index;
            for (let bit = 0; bit < 8; bit++)
                value = value & 1 ? polynomial ^ (value >>> 1) : value >>> 1;
            return value >>> 0;
        }),
    ]),
);
function crc32(bytes, table) {
    let value = 0xffffffff;
    for (const byte of bytes)
        value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
}
export const checksumTools = [
    [
        "checksum_crc32",
        "Compute the CRC-32 checksum of UTF-8 text. variant crc32 (default) is the IEEE 802.3 polynomial zip archives and PNG chunks use; crc32c is Castagnoli's, used by ext4, iSCSI and SSE4.2. It catches accidental corruption; it is not a cryptographic hash and must not be used to verify authenticity.",
        {
            text,
            variant: z
                .enum(["crc32", "crc32c"])
                .default("crc32")
                .describe(
                    "crc32 is the IEEE polynomial (zip, gzip, PNG); crc32c is Castagnoli's (ext4, iSCSI).",
                ),
        },
        ({ text, variant }) => {
            const bytes = new TextEncoder().encode(text),
                value = crc32(bytes, TABLES[variant]);
            return {
                bytes: bytes.length,
                crc32: value.toString(16).padStart(8, "0"),
                decimal: value,
            };
        },
    ],
];
