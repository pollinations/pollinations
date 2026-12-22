import { gen, genText } from "../../lib/api.js";
import { fail } from "../../lib/output.js";

// Gen serves E2B's API here, so E2B's own CLI and SDKs work against it.
const E2B_PATH = "/alpha/e2b";

/** E2B's IDs, or Azure's UUIDs: the same shape ssh.ts checks, so an id
 * cannot carry path segments, queries, or fragments into the gen URLs
 * every sandbox subcommand calls with the account's key. */
const sandboxId = (id: string) => {
    if (!/^[a-z0-9-]+$/.test(id)) fail(`Expected a sandbox id, got "${id}"`);
    return id;
};
// Each create or connect keeps the sandbox paid for this long.
export const LEASE_SECONDS = 600;

export interface Connection {
    sandboxID: string;
    domain?: string | null;
    envdAccessToken?: string;
    trafficAccessToken?: string | null;
    // Gen's note on create when the sandbox's polli login needs funding.
    notice?: string;
}

export type Sandbox = {
    sandboxID: string;
    templateID: string;
    alias?: string;
    // The dashboard puts the sandbox's name here.
    metadata?: Record<string, string>;
    state: string;
    cpuCount: number;
    memoryMB: number;
    endAt: string;
};

export interface LogEntry {
    timestamp: string;
    level: string;
    message: string;
    fields: Record<string, string>;
}

// E2B's largest timeout, about 68 years: polli's "never expires".
export const KEEP_SECONDS = 2 ** 31 - 1;

export const createSandbox = (
    templateID: string,
    timeout = LEASE_SECONDS,
    autoResume = false,
    publish = false,
) =>
    gen<Connection>(`${E2B_PATH}/sandboxes`, {
        method: "POST",
        body: {
            templateID,
            timeout,
            autoPause: true,
            ...(autoResume && { autoResume: { enabled: true } }),
            ...(publish && { publish }),
        },
    });

// Running and paused ones.
export const listSandboxes = () => gen<Sandbox[]>(`${E2B_PATH}/v2/sandboxes`);

export const getSandbox = (id: string) =>
    gen<Sandbox>(`${E2B_PATH}/sandboxes/${sandboxId(id)}`);

// E2B answers 204 with no body.
export const killSandbox = (id: string) =>
    genText(`${E2B_PATH}/sandboxes/${sandboxId(id)}`, { method: "DELETE" });

// Resumes a paused sandbox and keeps it running for at least `timeout`
// seconds, paying in advance for time not yet paid. A refusal reads as Gen's
// sentence, not its JSON, since ssh shows it on one line.
export const connectSandbox = (id: string, timeout = LEASE_SECONDS) =>
    gen<Connection>(`${E2B_PATH}/sandboxes/${sandboxId(id)}/connect`, {
        method: "POST",
        body: { timeout },
    }).catch((err) => {
        let refusal: string | undefined;
        try {
            // Gen refuses with E2B's {code, message}.
            refusal = JSON.parse(err.body).message;
        } catch {
            // Not a refusal, such as a network error: keep it as it is.
        }
        if (!refusal) throw err;
        throw new Error(`${refusal}\nSee your sandboxes: polli sandbox list`);
    });

// Paused sandboxes keep their files and memory and cost nothing. A pause ends
// a timeout over 10 minutes.
export const pauseSandbox = (id: string) =>
    genText(`${E2B_PATH}/sandboxes/${sandboxId(id)}/pause`, {
        method: "POST",
    });

// E2B's system log: sandbox start, and each process started through it.
export const sandboxLogs = (id: string) =>
    gen<{ logEntries: LogEntry[] }>(
        `${E2B_PATH}/sandboxes/${sandboxId(id)}/logs`,
    );
