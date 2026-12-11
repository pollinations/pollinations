import { toFixedPoint } from "@shared/registry/public-pricing.ts";
import {
    allowanceUnavailable,
    createSeller,
    invalidZeroClickSignature,
    paymentRequired,
} from "@zeroclickai/sellers";

/**
 * ZeroClick sells this API to agents on its storefront and forwards their
 * requests here, signed. Buyers hold a credit balance with ZeroClick, not an
 * account here, so a verified request runs on one internal account and its
 * cost is then reported to ZeroClick, which charges the buyer.
 */

/** What ZeroClick adds to our price. Only the model lists need it here. */
const MARKUP = 1.1;
/** The storefront's one meter: a unit is a millionth of a dollar at our price. */
const METER = "pollen_micros";

/** The storefront's services and the only routes a ZeroClick request may reach. */
const SERVICES: [service: string, route: RegExp][] = [
    [
        "model-lists",
        /^GET \/(v1\/|(text|image|audio|video|3d|embeddings)\/)?models$/,
    ],
    [
        "text-generation",
        /^(POST \/(v1\/(chat\/completions|responses|messages)|text)|GET \/text\/.+)$/,
    ],
    [
        "image-generation",
        /^(POST \/v1\/images\/(generations|edits)|GET \/image\/.+)$/,
    ],
    [
        "audio-generation",
        /^(POST \/v1\/audio\/(speech|speech\/with-timestamps|transcriptions|voice-changer|voice-isolator)|GET \/audio\/.+)$/,
    ],
    ["embeddings", /^POST \/v1\/embeddings$/],
    ["video-generation", /^GET \/video\/.+$/],
    ["3d-generation", /^(GET|POST) \/3d\/.+$/],
];

type ZeroClickEnv = Pick<
    CloudflareBindings,
    | "ZEROCLICK_SIGNING_SECRETS"
    | "ZEROCLICK_USAGE_READ_KEY"
    | "ZEROCLICK_USAGE_WRITE_KEY"
    | "ZEROCLICK_HOUSE_KEY"
>;

function seller(env: ZeroClickEnv) {
    if (
        !env.ZEROCLICK_SIGNING_SECRETS ||
        !env.ZEROCLICK_USAGE_READ_KEY ||
        !env.ZEROCLICK_USAGE_WRITE_KEY ||
        !env.ZEROCLICK_HOUSE_KEY
    )
        return undefined;
    return createSeller({
        // ZeroClick's own format: comma-separated `kid:secret` pairs
        signingSecrets: Object.fromEntries(
            env.ZEROCLICK_SIGNING_SECRETS.split(",").map((pair) =>
                pair.split(":"),
            ),
        ),
        usageReadKey: env.ZEROCLICK_USAGE_READ_KEY,
        usageWriteKey: env.ZEROCLICK_USAGE_WRITE_KEY,
    });
}

const microDollars = (cost: number) =>
    cost > 0 ? Math.max(1, Math.round(cost * 1e6)) : 0;

/** Prices are the numeric strings in a `pricing` object or under `price`. */
function markUpPrices(value: unknown, key = ""): unknown {
    if (Array.isArray(value))
        return value.map((item) => markUpPrices(item, key));
    if (value && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value).map(([name, item]) => [
                name,
                markUpPrices(item, key === "pricing" ? "price" : name),
            ]),
        );
    return key === "price" && typeof value === "string" && Number(value) > 0
        ? toFixedPoint(Number(value) * MARKUP)
        : value;
}

/**
 * Wraps the app. A signed request is verified and handed on as the internal
 * account's; the `zc-*` headers it keeps tell later steps whom to bill. An
 * unsigned request loses any `zc-*` header, so those steps can trust them.
 */
export async function withZeroClick(
    request: Request,
    env: ZeroClickEnv,
    serve: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
    const headers = new Headers(request.headers);
    if (!headers.has("zc-signature")) {
        const claimed = [...headers.keys()].filter((name) =>
            name.startsWith("zc-"),
        );
        if (claimed.length === 0) return serve(request);
        for (const name of claimed) headers.delete(name);
        return serve(new Request(request, { headers }));
    }

    const verified = await seller(env)?.verifyRequest(request);
    if (!verified?.ok) return verified?.response ?? invalidZeroClickSignature();
    const route = `${request.method} ${new URL(request.url).pathname}`;
    const service = SERVICES.find(([, pattern]) => pattern.test(route))?.[0];
    if (!service) return Response.json({ error: "not_found" }, { status: 404 });

    headers.delete("zc-signature");
    headers.set("zc-service", service);
    headers.set("authorization", `Bearer ${env.ZEROCLICK_HOUSE_KEY}`);
    const response = await serve(new Request(request, { headers }));
    if (service !== "model-lists" || !response.ok) return response;
    // Buyers pay ZeroClick's price, so the list shows that price.
    const listHeaders = new Headers(response.headers);
    listHeaders.delete("content-length");
    return Response.json(markUpPrices(await response.json()), {
        status: response.status,
        headers: listHeaders,
    });
}

/**
 * The refusal for a ZeroClick request whose buyer cannot cover `cost`, or
 * nothing when the request may run. ZeroClick turns the 402 into the price it
 * shows the buyer. Its own probes carry no buyer and get the same answer.
 */
export async function zeroClickRefusal(
    headers: Headers,
    env: ZeroClickEnv,
    cost: number,
): Promise<Response | undefined> {
    const serviceSlug = headers.get("zc-service");
    const zcRequestId = headers.get("zc-request-id");
    if (!serviceSlug || !zcRequestId) return undefined;
    // A zero estimate (a model without price history) still needs a funded buyer.
    const maxQuantity = Math.max(1, microDollars(cost));

    const price = { serviceSlug, usage: [{ meterSlug: METER, maxQuantity }] };
    if (!headers.get("zc-agent-id")) return paymentRequired(price);
    const allowance = await seller(env)
        ?.checkAllowance({ zcRequestId, ...price })
        .catch(() => undefined);
    if (!allowance) return allowanceUnavailable();
    return allowance.allowed ? undefined : paymentRequired(price);
}

/** Charges the buyer what the request cost us; ZeroClick adds its markup. */
export async function reportZeroClickUsage(
    headers: Headers,
    env: ZeroClickEnv,
    cost: number,
): Promise<void> {
    const serviceSlug = headers.get("zc-service");
    const zcAgentId = headers.get("zc-agent-id");
    const zcRequestId = headers.get("zc-request-id");
    const quantity = microDollars(cost);
    if (!serviceSlug || !zcAgentId || !zcRequestId || quantity === 0) return;
    // The request id makes a repeated report the same charge, not a second one.
    await seller(env)?.reportUsage({
        zcAgentId,
        idempotencyKey: zcRequestId,
        serviceSlug,
        meterSlug: METER,
        quantity,
    });
}
