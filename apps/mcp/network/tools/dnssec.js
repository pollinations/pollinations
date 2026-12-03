import { z } from "zod";
import { readResponseText } from "../../../../shared/response-bytes.ts";

const RR_RRSIG = 46;
const RR_DNSKEY = 48;
const RR_DS = 43;
const RR_TYPE_NAMES = { DNSKEY: RR_DNSKEY, RRSIG: RR_RRSIG, DS: RR_DS };
// DNSSEC algorithms this tool can verify with WebCrypto primitives.
const ALGORITHM_NAMES = {
    8: "RSA-SHA256",
    13: "ECDSA-P256-SHA256",
    15: "Ed25519",
};
const STATUS_RANK = { secure: 0, insecure: 1, bogus: 2 };

// DoH JSON query with the DNSSEC OK (do=1) bit set, so signed responses
// include RRSIG records (Cloudflare JSON DoH contract from guus6457/#17697).
export async function queryDnssec(
    name,
    type,
    signal = AbortSignal.timeout(10000),
) {
    const url = new URL("https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", name);
    url.searchParams.set("type", type.toUpperCase());
    url.searchParams.set("do", "1");
    const response = await fetch(url, {
        headers: { Accept: "application/dns-json" },
        redirect: "manual",
        signal,
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`DNS resolver returned HTTP ${response.status}`);
    }
    return JSON.parse(
        await readResponseText(
            response,
            262144,
            () => new Error("DNS response exceeds 256 KiB"),
        ),
    );
}

function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++)
        out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

function u16(value) {
    return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

function u32(value) {
    return new Uint8Array([
        (value >>> 24) & 0xff,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
    ]);
}

// Cloudflare DoH JSON carries rdata in RFC 1035 §5 presentation format
// (e.g. DNSKEY "256 3 13 <b64>", RRSIG "DNSKEY 13 2 ...", DS "2371 13 2 <hex>").
// Rebuild wire-format rdata so signature and digest math can consume it.
function parsePresentationRdata(type, text) {
    const parts = text.trim().split(/\s+/);
    if (type === RR_DNSKEY) {
        const key = base64ToBytes(parts.slice(3).join(""));
        const rdata = new Uint8Array(4 + key.length);
        rdata.set(u16(Number(parts[0])));
        rdata[2] = Number(parts[1]);
        rdata[3] = Number(parts[2]);
        rdata.set(key, 4);
        return rdata;
    }
    if (type === RR_RRSIG) {
        const typeCovered = Number(parts[0]) || RR_TYPE_NAMES[parts[0]];
        const signer = wireName(parts[7]);
        const signature = base64ToBytes(parts.slice(8).join(""));
        return concatBytes(
            [
                u16(typeCovered),
                Uint8Array.from([Number(parts[1]), Number(parts[2])]),
                u32(Number(parts[3])),
                u32(Number(parts[4])),
                u32(Number(parts[5])),
                u16(Number(parts[6])),
                signer,
                signature,
            ],
            18 + signer.length + signature.length,
        );
    }
    if (type === RR_DS) {
        const digest = hexToBytes(parts[3]);
        const rdata = new Uint8Array(4 + digest.length);
        rdata.set(u16(Number(parts[0])));
        rdata[2] = Number(parts[1]);
        rdata[3] = Number(parts[2]);
        rdata.set(digest, 4);
        return rdata;
    }
    throw new Error(`unsupported record type ${type} for DNSSEC validation`);
}

function bytesToHex(bytes) {
    let hex = "";
    for (const b of bytes) hex += b.toString(16).padStart(2, "0");
    return hex;
}

function bytesToB64url(bytes) {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin)
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
}

function concatBytes(parts, total) {
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

// Canonical wire-format owner name (RFC 4034 section 6.2: lowercase labels).
function wireName(name) {
    const clean = name.toLowerCase().replace(/\.$/, "");
    if (clean === "") return new Uint8Array([0]);
    const labels = clean.split(".");
    const out = new Uint8Array(labels.reduce((n, l) => n + 1 + l.length, 1));
    let offset = 0;
    for (const label of labels) {
        out[offset++] = label.length;
        for (let i = 0; i < label.length; i++)
            out[offset++] = label.charCodeAt(i) & 0xff;
    }
    out[offset] = 0;
    return out;
}

function labelCount(name) {
    const clean = name.replace(/\.$/, "");
    return clean === "" ? 0 : clean.split(".").length;
}

function compareRdata(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
}

// Key tag per RFC 4034 Appendix B: one's-complement sum of 16-bit words,
// folding the overflow back into the low 16 bits.
function keyTag(dnskeyRdata) {
    let ac = 0;
    for (let i = 0; i < dnskeyRdata.length; i++)
        ac += i & 1 ? dnskeyRdata[i] : dnskeyRdata[i] << 8;
    ac += (ac >> 16) & 0xffff;
    return ac & 0xffff;
}

function records(response, type) {
    return (response.Answer ?? [])
        .filter((r) => r.type === type)
        .map((r) => ({
            name: r.name,
            rdata: parsePresentationRdata(type, r.data),
        }));
}

// RRSIG rdata (RFC 4034 section 3.1): fixed 18-byte prefix, signer name in
// wire format, then the signature. Returns the offset where the name ends.
function parseRrsig(rdata) {
    let offset = 18;
    while (offset < rdata.length && rdata[offset] !== 0)
        offset += 1 + rdata[offset];
    if (offset >= rdata.length)
        throw new Error("RRSIG signer name is malformed");
    offset += 1;
    const view = new DataView(rdata.buffer, rdata.byteOffset, rdata.byteLength);
    return {
        rdata,
        typeCovered: view.getUint16(0),
        algorithm: rdata[2],
        labels: rdata[3],
        originalTtl: view.getUint32(4),
        expiration: view.getUint32(8),
        inception: view.getUint32(12),
        keyTag: view.getUint16(16),
        signer: rdata.subarray(18, offset),
        signerEnd: offset,
        signature: rdata.subarray(offset),
    };
}

// Signed data (RFC 4034 section 3.1.8.1): RRSIG rdata minus the signature,
// followed by every RR of the set in canonical form, sorted by rdata.
function signedData(sig, rrs) {
    const parts = [sig.rdata.subarray(0, sig.signerEnd)];
    let total = sig.signerEnd;
    for (const rr of [...rrs].sort((a, b) => compareRdata(a.rdata, b.rdata))) {
        const owner = wireName(rr.name);
        const chunk = new Uint8Array(owner.length + 10 + rr.rdata.length);
        chunk.set(owner);
        const view = new DataView(chunk.buffer);
        view.setUint16(owner.length, RR_DNSKEY);
        view.setUint16(owner.length + 2, 1); // class IN
        view.setUint32(owner.length + 4, sig.originalTtl);
        view.setUint16(owner.length + 8, rr.rdata.length);
        chunk.set(rr.rdata, owner.length + 10);
        parts.push(chunk);
        total += chunk.length;
    }
    return concatBytes(parts, total);
}

// Verify one DNSKEY against signed data. Returns true/false, or null when the
// key's algorithm cannot be verified with WebCrypto primitives.
async function verifyDnskeySignature(sig, rrs, dnskey) {
    const algorithm = dnskey.rdata[3];
    const pub = dnskey.rdata.subarray(4);
    if (algorithm === 8) {
        // RFC 3110: 1-byte exponent length, or 0x00 + 2-byte length when >255.
        let offset = 0;
        let exponentLength = pub[offset++];
        if (exponentLength === 0) {
            exponentLength = (pub[offset] << 8) | pub[offset + 1];
            offset += 2;
        }
        const key = await crypto.subtle.importKey(
            "jwk",
            {
                kty: "RSA",
                n: bytesToB64url(pub.subarray(offset + exponentLength)),
                e: bytesToB64url(pub.subarray(offset, offset + exponentLength)),
            },
            { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
            false,
            ["verify"],
        );
        return crypto.subtle.verify(
            { name: "RSASSA-PKCS1-v1_5" },
            key,
            sig.signature,
            signedData(sig, rrs),
        );
    }
    if (algorithm === 13) {
        // RFC 6605: raw 64-byte x||y point; RRSIG signature is raw r||s, which
        // is exactly what WebCrypto ECDSA verify expects.
        if (pub.length !== 64 || sig.signature.length !== 64) return false;
        const key = await crypto.subtle.importKey(
            "jwk",
            {
                kty: "EC",
                crv: "P-256",
                x: bytesToB64url(pub.subarray(0, 32)),
                y: bytesToB64url(pub.subarray(32)),
            },
            { name: "ECDSA", namedCurve: "P-256" },
            false,
            ["verify"],
        );
        return crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            key,
            sig.signature,
            signedData(sig, rrs),
        );
    }
    if (algorithm === 15) {
        // RFC 8080: raw 32-byte key, 64-byte R||S signature, no hashing.
        if (pub.length !== 32) return false;
        const key = await crypto.subtle.importKey(
            "raw",
            pub,
            { name: "Ed25519" },
            false,
            ["verify"],
        );
        return crypto.subtle.verify(
            { name: "Ed25519" },
            key,
            sig.signature,
            signedData(sig, rrs),
        );
    }
    return null;
}

async function dsDigestHex(digestType, dnskey, name) {
    const hash =
        digestType === 2 ? "SHA-256" : digestType === 1 ? "SHA-1" : null;
    if (!hash) return null;
    const owner = wireName(name);
    const data = concatBytes(
        [owner, dnskey.rdata],
        owner.length + dnskey.rdata.length,
    );
    return bytesToHex(new Uint8Array(await crypto.subtle.digest(hash, data)));
}

function parentZone(domain) {
    const clean = domain.replace(/\.$/, "");
    const dot = clean.indexOf(".");
    if (dot === -1 || dot === clean.length - 1) return null;
    return clean.slice(dot + 1);
}

async function safeQuery(query, name, type) {
    try {
        return await query(name, type);
    } catch (error) {
        throw new Error(
            `dnssec query for ${name}/${type} failed: ${error.message ?? error}`,
        );
    }
}

// Self-checks a zone's DNSKEY RRset (the anchor step of the chain).
// Returns { status, reason } where reason is null on success.
async function verifyZoneApex(queryResult, zone, nowSeconds) {
    const keys = records(queryResult, RR_DNSKEY);
    const sigs = records(queryResult, RR_RRSIG).map((r) => parseRrsig(r.rdata));
    if (!keys.length)
        return {
            status: "insecure",
            reason: `zone ${zone} has no DNSKEY RRset`,
            keys,
            sig: null,
        };
    const sig = sigs.find((s) => s.typeCovered === RR_DNSKEY);
    if (!sig)
        return {
            status: "insecure",
            reason: `zone ${zone} DNSKEY RRset has no RRSIG`,
            keys,
            sig: null,
        };
    const zoneKeys = keys.filter(
        (k) => k.rdata[2] === 3 && k.rdata[0] & 0x01, // protocol 3, zone-key flag 0x0100
    );
    const signingKey = zoneKeys.find(
        (k) => keyTag(k.rdata) === sig.keyTag && k.rdata[3] === sig.algorithm,
    );
    if (!ALGORITHM_NAMES[sig.algorithm])
        return {
            status: "insecure",
            reason: `algorithm not verified: ${sig.algorithm}`,
            keys,
            sig,
        };
    if (sig.labels !== labelCount(zone))
        return {
            status: "insecure",
            reason: `RRSIG covers ${sig.labels} labels but ${zone} has ${labelCount(zone)} (wildcards not handled)`,
            keys,
            sig,
        };
    if (!signingKey)
        return {
            status: "bogus",
            reason: `no DNSKEY (protocol 3, zone flag) matches RRSIG key tag ${sig.keyTag}`,
            keys,
            sig,
        };
    if (nowSeconds < sig.inception || nowSeconds > sig.expiration)
        return {
            status: "bogus",
            reason: `RRSIG validity window (inception ${new Date(sig.inception * 1000).toISOString()}, expiration ${new Date(sig.expiration * 1000).toISOString()}) excludes ${new Date(nowSeconds * 1000).toISOString()}`,
            keys,
            sig,
        };
    const valid = await verifyDnskeySignature(sig, keys, signingKey);
    if (valid === null)
        return {
            status: "insecure",
            reason: `algorithm not verified: ${signingKey.rdata[3]}`,
            keys,
            sig,
        };
    if (!valid)
        return {
            status: "bogus",
            reason: `zone ${zone} DNSKEY RRset signature verification failed`,
            keys,
            sig,
        };
    return { status: "secure", reason: null, keys, sig };
}

// Cryptographic DNSSEC chain validation for one domain:
// child DNSKEY RRset self-signature, parent-zone DS match, parent apex
// self-signature. Anchored at the parent zone; the root is not walked.
export async function dnssecValidate(domain, deps = {}) {
    const query = deps.query ?? queryDnssec;
    const nowSeconds = (deps.now ?? (() => Math.floor(Date.now() / 1000)))();
    const clean = domain.toLowerCase().replace(/\.$/, "");
    const parent = parentZone(clean);
    const reasons = [];
    let status = "secure";
    const demote = (next, reason) => {
        reasons.push(reason);
        if (STATUS_RANK[next] > STATUS_RANK[status]) status = next;
    };

    const [keyResult, dsResult, parentResult] = await Promise.all([
        safeQuery(query, clean, "DNSKEY"),
        safeQuery(query, clean, "DS"),
        parent ? safeQuery(query, parent, "DNSKEY") : Promise.resolve(null),
    ]);

    let algorithm = null;
    let keyTagUsed = null;
    let dsMatch = null;

    if (keyResult.Status === 3) {
        demote("insecure", "domain does not exist (NXDOMAIN)");
        return {
            domain: clean,
            status,
            algorithm,
            key_tag: keyTagUsed,
            ds_match: dsMatch,
            reasons,
        };
    }

    const apex = await verifyZoneApex(keyResult, clean, nowSeconds);
    if (apex.sig) {
        algorithm = apex.sig.algorithm;
        keyTagUsed = apex.sig.keyTag;
    }
    demote(
        apex.status,
        apex.reason ??
            `DNSKEY RRset signature verified with algorithm ${ALGORITHM_NAMES[apex.sig?.algorithm]} (key tag ${apex.sig?.keyTag})`,
    );

    if (apex.status === "secure") {
        if (!parent) {
            demote("insecure", "no parent zone to anchor trust");
        } else {
            const dsRecords = records(dsResult, RR_DS);
            if (dsResult.Status === 2)
                demote("insecure", `DS lookup for ${clean} failed (SERVFAIL)`);
            else if (!dsRecords.length)
                demote(
                    "insecure",
                    `no DS record for ${clean} in parent zone ${parent} (insecure delegation)`,
                );
            else {
                dsMatch = false;
                const digestReasons = [];
                for (const ds of dsRecords) {
                    const digestType =
                        ds.rdata[3] === 2
                            ? "SHA-256"
                            : ds.rdata[3] === 1
                              ? "SHA-1"
                              : null;
                    if (!digestType) {
                        digestReasons.push(
                            `DS digest type ${ds.rdata[3]} not verified`,
                        );
                        continue;
                    }
                    const candidates = apex.keys.filter(
                        (k) =>
                            keyTag(k.rdata) ===
                                ((ds.rdata[0] << 8) | ds.rdata[1]) &&
                            k.rdata[3] === ds.rdata[2],
                    );
                    let digestHex = null;
                    for (const candidate of candidates) {
                        digestHex = await dsDigestHex(
                            ds.rdata[3],
                            candidate,
                            clean,
                        );
                        if (
                            digestHex !== null &&
                            digestHex === bytesToHex(ds.rdata.subarray(4))
                        ) {
                            dsMatch = true;
                            break;
                        }
                    }
                    if (!dsMatch && candidates.length)
                        digestReasons.push(
                            `${digestType} digest of key tag ${(ds.rdata[0] << 8) | ds.rdata[1]} does not match DS record`,
                        );
                }
                if (dsMatch) {
                    reasons.push(
                        `DS record matches DNSKEY at parent zone ${parent}`,
                    );
                    const chain = await verifyZoneApex(
                        parentResult,
                        parent,
                        nowSeconds,
                    );
                    if (chain.status === "secure")
                        reasons.push(
                            `parent zone ${parent} DNSKEY RRset self-signature verified`,
                        );
                    else demote(chain.status, chain.reason);
                } else {
                    reasons.push(...digestReasons);
                    demote(
                        "bogus",
                        "no DS record matches any DNSKEY (key tag, algorithm and digest)",
                    );
                }
            }
        }
    }

    return {
        domain: clean,
        status,
        algorithm,
        key_tag: keyTagUsed,
        ds_match: dsMatch,
        reasons,
    };
}

export const dnssecTools = [
    [
        "dnssec_validate",
        "Validate a domain's DNSSEC chain of trust. Fetches DNSKEY, RRSIG and DS records through DNSSEC-aware DNS-over-HTTPS, cryptographically verifies the RRSIG signature over the DNSKEY RRset (RSA-SHA256, ECDSA-P256-SHA256, Ed25519) and checks the child DNSKEY against the parent zone's DS digest (SHA-256, SHA-1 fallback). Returns { domain, status: secure|insecure|bogus, algorithm, key_tag, ds_match, reasons }; reasons always lists what was checked or failed. The chain is anchored at the parent zone's self-signed DNSKEY RRset; the root trust anchor is not walked. Read-only; no caller credentials are sent.",
        {
            domain: z
                .string()
                .trim()
                .min(1)
                .max(254)
                .regex(/^(?:[a-zA-Z0-9_*-]{1,63}\.)*[a-zA-Z0-9_*-]{1,63}\.?$/)
                .describe(
                    "Zone apex to validate, in ASCII/punycode (e.g. example.com)",
                ),
        },
        ({ domain }) => dnssecValidate(domain),
    ],
];
