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
const ENVD_TIMEOUT_MS = 60_000;
const MAX_ENVD_ERROR_BYTES = 4_096;
const MAX_ENVD_RESPONSE_BYTES = 16 * 1024 * 1024;
// Windows' ssh can't share a connection between ssh, scp and rsync. Elsewhere
// its socket path must stay under 104 bytes, and OpenSSH adds 17 to %C's 40.
const SHARES_CONNECTIONS =
    process.platform !== "win32" &&
    Buffer.byteLength(join(homedir(), ".ssh", "polli-")) + 57 < 104;

// Reject multi-label hosts and shell metacharacters before ProxyCommand runs
// (defense-in-depth for OpenSSH < 9.6, CVE-2023-51385 class).
const POSIX_HOST_PATTERN =
    '*.polli !*.*.polli "!*\'*" !*;* !*|* !*&* !*$* !*`* !*<* !*>* !*(* !*)* !*\\*';
const WIN32_HOST_PATTERN =
    '*.polli !*.*.polli "!*\'*" !*;* !*|* !*&* !*$* !*`* !*<* !*>* !*(* !*)* !*^* !*%*';

export function posixShellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface RenderSshConfigOptions {
    execPath: string;
    scriptPath: string;
    sshDir: string;
    sshKey: string;
    controlPath?: string;
    platform?: NodeJS.Platform;
}

export function renderSshConfig({
    execPath,
    scriptPath,
    sshDir,
    sshKey,
    controlPath,
    platform = process.platform,
}: RenderSshConfigOptions): string {
    const isWin = platform === "win32";
    const hostPattern = isWin ? WIN32_HOST_PATTERN : POSIX_HOST_PATTERN;
    const proxyCommand = isWin
        ? `"${execPath}" "${scriptPath}" sandbox proxy "%h"`
        : `${posixShellQuote(execPath)} ${posixShellQuote(scriptPath)} sandbox proxy '%h'`;

    return [
        "# Written by `polli sandbox ssh-config`.",
        `Host ${hostPattern}`,
        "    User user",
        `    IdentityFile "${sshKey}"`,
        "    IdentitiesOnly yes",
        `    UserKnownHostsFile "${join(sshDir, "known_hosts")}"`,
        "    StrictHostKeyChecking accept-new",
        // Gen serves sandbox ports on Cloudflare, which closes a
        // WebSocket after 100 seconds without data.
        "    ServerAliveInterval 30",
        `    ProxyCommand ${proxyCommand}`,
        // Later ssh, scp and rsync reuse the first connection, up to 10
        // minutes after it ends.
        ...(controlPath
            ? [
                  "    ControlMaster auto",
                  `    ControlPath "${controlPath}"`,
                  "    ControlPersist 10m",
              ]
            : []),
        "",
    ].join("\n");
}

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

// The domain connect returns, gen's for both providers. Azure's own port URLs
// name the sandbox first.
const sandboxUrl = (s: Connection, port: number, scheme = "https") =>
    s.domain?.endsWith(".adcproxy.io")
        ? `${scheme}://${s.sandboxID}--${port}.${s.domain}`
        : `${scheme}://${port}-${s.sandboxID}.${s.domain || "e2b.app"}`;

async function readBoundedBytes(
    res: Response,
    maxBytes: number,
    onOverflow: "truncate" | "throw",
): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (total + value.byteLength > maxBytes) {
                if (onOverflow === "throw") {
                    await reader.cancel().catch(() => {});
                    throw new Error(
                        `envd response exceeded ${maxBytes} bytes`,
                    );
                }
                const remaining = maxBytes - total;
                if (remaining > 0) {
                    chunks.push(Buffer.from(value.subarray(0, remaining)));
                }
                await reader.cancel().catch(() => {});
                break;
            }
            chunks.push(Buffer.from(value));
            total += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks);
}

export function parseConnectFrames(body: Buffer): {
    output: string;
    exitCode: number | undefined;
} {
    let output = "";
    let exitCode: number | undefined;
    let at = 0;
    while (at + 5 <= body.length) {
        const length = body.readUInt32BE(at + 1);
        if (at + 5 + length > body.length) {
            throw new Error(
                `envd: truncated Connect frame (expected ${length} bytes, ${body.length - (at + 5)} available)`,
            );
        }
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
    if (at < body.length) {
        throw new Error("envd: truncated Connect frame header");
    }
    return { output, exitCode };
}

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
        headers: {
            "content-type": "application/connect+json",
            authorization: `Basic ${Buffer.from("root:").toString("base64")}`,
            ...(s.envdAccessToken && { "x-access-token": s.envdAccessToken }),
        },
        body: frame,
        redirect: "error",
        signal: AbortSignal.timeout(ENVD_TIMEOUT_MS),
    });
    if (!res.ok) {
        const errBody = await readBoundedBytes(
            res,
            MAX_ENVD_ERROR_BYTES,
            "truncate",
        );
        throw new Error(`envd ${res.status}: ${errBody.toString("utf8")}`);
    }
    const body = await readBoundedBytes(res, MAX_ENVD_RESPONSE_BYTES, "throw");
    const { output, exitCode } = parseConnectFrames(body);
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
    const configContent = renderSshConfig({
        execPath: process.execPath,
        scriptPath: realpathSync(process.argv[1]),
        sshDir: SSH_DIR,
        sshKey: SSH_KEY,
        controlPath: SHARES_CONNECTIONS
            ? join(homedir(), ".ssh", "polli-%C")
            : undefined,
    });
    writeFileSync(SSH_CONFIG, configContent, { mode: 0o600 });
    chmodSync(SSH_CONFIG, 0o600);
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
