import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    fstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    statSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fail, printInfo } from "../../lib/output.js";
import bootstrap from "./bootstrap.sh?raw";
import { type Connection, connectSandbox } from "./e2b.js";

const SSH_DIR = join(homedir(), ".pollinations", "ssh");
const SSH_KEY = join(SSH_DIR, "id_ed25519");
const SSH_CONFIG = join(SSH_DIR, "config");
const USER_SSH_CONFIG = join(homedir(), ".ssh", "config");
const INCLUDE = "Include ~/.pollinations/ssh/config";
// websocat in the sandbox relays this port's WebSocket to sshd.
const SSH_PORT = 8022;
// Renews the lease well before it runs out while a connection is open.
const RENEW_MS = 300_000;
// Windows' ssh can't share a connection between ssh, scp and rsync. Elsewhere
// its socket path must stay under 104 bytes, and OpenSSH adds 17 to %C's 40.
const SHARES_CONNECTIONS =
    process.platform !== "win32" &&
    Buffer.byteLength(join(homedir(), ".ssh", "polli-")) + 57 < 104;

// With ControlPersist, ssh sends the proxy's stderr to /dev/null (OpenSSH's
// sshconnect.c), so the proxy writes to the terminal instead. VS Code runs ssh
// without one and only says the connection closed.
export function stderrToTerminal() {
    let tty: number;
    try {
        if (fstatSync(2).rdev !== statSync("/dev/null").rdev) return;
        tty = openSync("/dev/tty", "w");
    } catch {
        return;
    }
    process.stderr.write = ((chunk: string | Uint8Array) => {
        try {
            writeSync(tty, Buffer.from(chunk));
        } catch {
            // The terminal closed while ssh kept the connection.
        }
        return true;
    }) as typeof process.stderr.write;
}

const SANDBOX_ID_PATTERN = /^[a-z0-9-]+$/i;
const SANDBOX_DOMAIN_PATTERN =
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const ENVD_TIMEOUT_MS = 60_000;
const ENVD_MAX_BODY_BYTES = 4 * 1024 * 1024;
const ENVD_MAX_ERROR_BYTES = 64 * 1024;

async function readBoundedBuffer(
    res: Response,
    maxBytes: number,
): Promise<Buffer> {
    const contentLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await res.body?.cancel();
        throw new Error(
            `envd response exceeded maximum size of ${maxBytes} bytes`,
        );
    }
    if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > maxBytes) {
            throw new Error(
                `envd response exceeded maximum size of ${maxBytes} bytes`,
            );
        }
        return buf;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new Error(
                    `envd response exceeded maximum size of ${maxBytes} bytes`,
                );
            }
            chunks.push(value);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks, total);
}

// The domain connect returns, gen's for both providers. Azure's own port URLs
// name the sandbox first.
export const sandboxUrl = (s: Connection, port: number, scheme = "https") => {
    if (!SANDBOX_ID_PATTERN.test(s.sandboxID)) {
        throw new Error("Invalid sandbox ID in connection response");
    }
    const domain = s.domain || "e2b.app";
    if (!SANDBOX_DOMAIN_PATTERN.test(domain)) {
        throw new Error("Invalid sandbox domain in connection response");
    }
    return domain.endsWith(".adcproxy.io")
        ? `${scheme}://${s.sandboxID}--${port}.${domain}`
        : `${scheme}://${port}-${s.sandboxID}.${domain}`;
};

// Runs a script as root through envd, the agent in every sandbox. Its
// Connect RPC takes and returns length-prefixed JSON messages.
async function runAsRoot(
    s: Connection,
    script: string,
    envs: Record<string, string>,
) {
    const request = Buffer.from(
        JSON.stringify({
            process: { cmd: "/bin/bash", args: ["-c", script], envs },
        }),
    );
    const frame = Buffer.alloc(5 + request.length);
    frame.writeUInt32BE(request.length, 1);
    request.copy(frame, 5);
    const res = await fetch(`${sandboxUrl(s, 49983)}/process.Process/Start`, {
        method: "POST",
        // Refuse redirects so custom x-access-token is never forwarded cross-origin.
        redirect: "error",
        signal: AbortSignal.timeout(ENVD_TIMEOUT_MS),
        headers: {
            "content-type": "application/connect+json",
            authorization: `Basic ${Buffer.from("root:").toString("base64")}`,
            ...(s.envdAccessToken && { "x-access-token": s.envdAccessToken }),
        },
        body: frame,
    });
    if (!res.ok) {
        const errBuf = await readBoundedBuffer(res, ENVD_MAX_ERROR_BYTES).catch(
            () => Buffer.from(""),
        );
        throw new Error(`envd ${res.status}: ${errBuf.toString("utf8")}`);
    }
    const body = await readBoundedBuffer(res, ENVD_MAX_BODY_BYTES);
    let output = "";
    let exitCode: number | undefined;
    for (let at = 0; at + 5 <= body.length; ) {
        const length = body.readUInt32BE(at + 1);
        const message = JSON.parse(
            body.subarray(at + 5, at + 5 + length).toString(),
        );
        // Flag 2 marks the end of the stream, which may carry an error.
        if (body[at] & 2 && message.error) {
            throw new Error(`envd: ${message.error.message}`);
        }
        const event = message.event ?? {};
        for (const data of [event.data?.stdout, event.data?.stderr]) {
            if (data) output += Buffer.from(data, "base64").toString();
        }
        // Protobuf JSON omits a zero exit code.
        if (event.end) exitCode = event.end.exitCode ?? 0;
        at += 5 + length;
    }
    if (exitCode !== 0) {
        throw new Error(`setup exited with ${exitCode}: ${output.trim()}`);
    }
}

// Pipes stdin and stdout to sshd in the sandbox; ssh runs this per connection.
export async function proxy(host: string) {
    const id = host.replace(/\.polli$/, "");
    // E2B's IDs, or Azure's UUIDs.
    if (!/^[a-z0-9-]+$/.test(id)) {
        fail(`Expected <sandbox-id>.polli, got "${host}"`);
    }
    if (typeof WebSocket === "undefined")
        fail("This needs Node.js 22 or newer");
    const sandbox = await connectSandbox(id);
    await runAsRoot(sandbox, bootstrap, {
        POLLI_SSH_KEY: readFileSync(`${SSH_KEY}.pub`, "utf8").trim(),
        POLLI_SSH_PORT: String(SSH_PORT),
    });
    const renew = setInterval(
        () =>
            connectSandbox(id).catch((err) =>
                process.stderr.write(`polli: lease renewal failed: ${err}\n`),
            ),
        RENEW_MS,
    );
    // Node's WebSocket accepts headers; a private sandbox needs its traffic token.
    const ws = new WebSocket(sandboxUrl(sandbox, SSH_PORT, "wss"), {
        headers: sandbox.trafficAccessToken
            ? { "e2b-traffic-access-token": sandbox.trafficAccessToken }
            : {},
    } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
            process.stdin.on("data", (chunk) => {
                ws.send(chunk);
                // Hold stdin while the socket drains so uploads stay in bounds.
                if (ws.bufferedAmount > 4_000_000) {
                    process.stdin.pause();
                    const wait = setInterval(() => {
                        if (ws.bufferedAmount > 1_000_000) return;
                        clearInterval(wait);
                        process.stdin.resume();
                    }, 10);
                }
            });
            process.stdin.on("end", () => ws.close());
        };
        ws.onmessage = (event) =>
            process.stdout.write(Buffer.from(event.data as ArrayBuffer));
        ws.onclose = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket to the sandbox failed"));
    }).finally(() => {
        clearInterval(renew);
        process.stdin.destroy();
    });
}

// A config written by a Windows editor ends its lines with \r\n, and split("\n")
// would keep the \r, so the same Include line would be added on every run.
export function hasSshInclude(current: string): boolean {
    return current.split(/\r?\n/).includes(INCLUDE);
}

export function setupSsh() {
    mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
    if (!existsSync(SSH_KEY)) {
        execFileSync("ssh-keygen", [
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            "polli-sandbox",
            "-f",
            SSH_KEY,
        ]);
    }
    // Absolute paths, so editors that start ssh without the shell's PATH work.
    const polli = `"${process.execPath}" "${realpathSync(process.argv[1])}"`;
    writeFileSync(
        SSH_CONFIG,
        [
            "# Written by `polli sandbox ssh-config`.",
            "Host *.polli",
            "    User user",
            `    IdentityFile "${SSH_KEY}"`,
            "    IdentitiesOnly yes",
            `    UserKnownHostsFile "${join(SSH_DIR, "known_hosts")}"`,
            "    StrictHostKeyChecking accept-new",
            // Gen serves sandbox ports on Cloudflare, which closes a
            // WebSocket after 100 seconds without data.
            "    ServerAliveInterval 30",
            `    ProxyCommand ${polli} sandbox proxy %h`,
            // Later ssh, scp and rsync reuse the first connection, up to 10
            // minutes after it ends.
            ...(SHARES_CONNECTIONS
                ? [
                      "    ControlMaster auto",
                      `    ControlPath "${join(homedir(), ".ssh", "polli-%C")}"`,
                      "    ControlPersist 10m",
                  ]
                : []),
            "",
        ].join("\n"),
    );
    const current = existsSync(USER_SSH_CONFIG)
        ? readFileSync(USER_SSH_CONFIG, "utf8")
        : "";
    if (!hasSshInclude(current)) {
        mkdirSync(join(homedir(), ".ssh"), { recursive: true, mode: 0o700 });
        // Include must come before any Host block to apply everywhere.
        writeFileSync(USER_SSH_CONFIG, `${INCLUDE}\n\n${current}`);
        chmodSync(USER_SSH_CONFIG, 0o600);
        printInfo(`Added "${INCLUDE}" to ${USER_SSH_CONFIG}`);
    }
}
