import type { Context } from "hono";
import {
    PUBLIC_URL_PROFILES,
    PUBLIC_URLS,
    STAGING_WORKERS,
} from "./public-urls.ts";

/**
 * The origin the request was sent to. Workers are attached to their public
 * hostnames directly, so this is the public origin. Client-sent forwarding
 * headers are ignored: nothing sits in front of the Workers to set them (#17462).
 */
export function getPublicOrigin(c: Context): string {
    return new URL(c.req.url).origin;
}

/** The URL the request was sent to. */
export function getPublicUrl(c: Context): URL {
    return new URL(c.req.url);
}

type Tier = keyof typeof PUBLIC_URLS.enter;
const TIERS = Object.keys(PUBLIC_URLS.enter) as Tier[];

/**
 * The gen <-> enter sibling of an origin on the same tier (staging.gen ->
 * staging.enter). Unknown origins such as localhost map to production.
 */
export function siblingOrigin(origin: string, to: "gen" | "enter"): string {
    const from = to === "gen" ? "enter" : "gen";
    if (origin === STAGING_WORKERS[from]) return STAGING_WORKERS[to];
    const { hostname } = new URL(origin);
    const tier = TIERS.find((t) =>
        Object.values(PUBLIC_URL_PROFILES).some(
            (profile) => new URL(profile[from][t]).hostname === hostname,
        ),
    );
    return PUBLIC_URLS[to][tier ?? "production"];
}
