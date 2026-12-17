// Runs a script as `user` through envd, the agent in every E2B sandbox, the
// way polli's ssh setup does (packages/polli-cli/src/commands/sandbox/ssh.ts).
// Its Connect RPC takes and returns length-prefixed JSON messages.

const SANDBOX_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DOMAIN_RE =
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

export const ENVD_TIMEOUT_MS = 60_000;
export const MAX_ENVD_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_ENVD_ERROR_BYTES = 16 * 1024;

async function readBoundedBytes(
    res: Response,
    maxBytes: number,
    label: string,
): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new Error(`${label} exceeded ${maxBytes} bytes`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}

export async function runInBox(
    box: {
        sandboxID: string;
        domain?: string | null;
        envdAccessToken?: string;
    },
    script: string,
    envs: Record<string, string>,
) {
    if (!SANDBOX_ID_RE.test(box.sandboxID)) {
        throw new Error("envd: invalid sandboxID");
    }
    const domain = box.domain || "e2b.app";
    if (!DOMAIN_RE.test(domain)) {
        throw new Error("envd: invalid sandbox domain");
    }
    const request = Buffer.from(
        JSON.stringify({
            process: {
                cmd: "/bin/bash",
                args: ["-c", script],
                envs,
                cwd: "/home/user",
            },
        }),
    );
    const frame = Buffer.alloc(5 + request.length);
    frame.writeUInt32BE(request.length, 1);
    request.copy(frame, 5);
    const res = await fetch(
        `https://49983-${box.sandboxID}.${domain}/process.Process/Start`,
        {
            method: "POST",
            headers: {
                "content-type": "application/connect+json",
                authorization: `Basic ${Buffer.from("user:").toString("base64")}`,
                ...(box.envdAccessToken && {
                    "x-access-token": box.envdAccessToken,
                }),
            },
            body: frame,
            // Workers fetch supports only "follow"/"manual"; "error" throws
            // TypeError at request time and would fail every call. "manual"
            // surfaces a 3xx as a non-ok response, handled by the error
            // branch below.
            redirect: "manual",
            signal: AbortSignal.timeout(ENVD_TIMEOUT_MS),
        },
    );
    if (!res.ok) {
        const errBuf = await readBoundedBytes(
            res,
            MAX_ENVD_ERROR_BYTES,
            "envd error response",
        ).catch(() => Buffer.from("(truncated)"));
        throw new Error(`envd ${res.status}: ${errBuf.toString("utf8")}`);
    }
    const body = await readBoundedBytes(
        res,
        MAX_ENVD_RESPONSE_BYTES,
        "envd response",
    );
    let output = "";
    let exitCode: number | undefined;
    for (let at = 0; at + 5 <= body.length; ) {
        const length = body.readUInt32BE(at + 1);
        if (at + 5 + length > body.length) {
            throw new Error("envd: truncated Connect-RPC frame");
        }
        const message = JSON.parse(
            body.subarray(at + 5, at + 5 + length).toString(),
        );
        if (body[at] & 2 && message.error)
            throw new Error(`envd: ${message.error.message}`);
        const event = message.event ?? {};
        for (const data of [event.data?.stdout, event.data?.stderr]) {
            if (data) output += Buffer.from(data, "base64").toString();
        }
        // Protobuf JSON omits a zero exit code.
        if (event.end) exitCode = event.end.exitCode ?? 0;
        at += 5 + length;
    }
    if (exitCode !== 0)
        throw new Error(
            `exited with ${exitCode}: ${output.trim().slice(-500)}`,
        );
    return output;
}
