import {
    createExecutionContext,
    env,
    runInDurableObject,
    waitOnExecutionContext,
} from "cloudflare:test";
import { slotKey } from "../../../shared/ip-slot.js";
import worker, { generateCacheKey } from "../src/index.js";

let lastIp = 0;
/**
 * An IP in a /24 no earlier call used: the IP slots, takeSlot's memo and the
 * daily quota are per /24
 */
export const nextIp = () => `10.0.${++lastIp}.1`;

/** Calls the Worker as the edge would, reads the body, then waits for its background work */
export async function call(
    path,
    {
        ip = nextIp(),
        host = "text.pollinations.ai",
        method,
        headers,
        body,
        testEnv = env,
        app = worker,
    } = {},
) {
    const ctx = createExecutionContext();
    const request = new Request(`https://${host}${path}`, {
        method,
        body,
        headers: { "cf-connecting-ip": ip, ...headers },
    });
    const response = await app.fetch(request, testEnv, ctx);
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    return { response, text };
}

/** A capture's headers, without the ones the edge adds */
export function capturedHeaders(raw) {
    const edge = ["date", "cf-ray", "cf-cache-status", "server"];
    const lines = raw.trim().split(/\r?\n/).slice(1);
    const pairs = lines.map((line) => {
        const at = line.indexOf(":");
        return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
    });
    const headers = new Map(pairs.filter(([name]) => !edge.includes(name)));
    // The Workers expose Retry-After to browser code, after the VM's list
    const exposed = headers.get("access-control-expose-headers");
    if (exposed) {
        const separator = exposed.includes(", ") ? ", " : ",";
        headers.set(
            "access-control-expose-headers",
            exposed.replace(
                /Payment-Response(?=,|$)/,
                `Payment-Response${separator}Retry-After`,
            ),
        );
    }
    return headers;
}

export const storedAt = async (path, method = "GET") =>
    env.TEXT_BUCKET.head(
        await generateCacheKey(
            new Request(`https://text.pollinations.ai${path}`, { method }),
        ),
    );

export const alarmOf = (ip) =>
    runInDurableObject(env.IP_SLOT.getByName(slotKey(ip)), (_slot, state) =>
        state.storage.getAlarm(),
    );
