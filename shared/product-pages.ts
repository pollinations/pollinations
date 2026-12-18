export const enterPages = [
    "/",
    "/top-up",
    "/sign-in",
    "/app/sign-in",
    "/authorize",
    "/grant",
    "/device",
    "/edit-key",
    "/error",
    "/merge",
    "/privacy",
    "/terms",
    "/refunds",
    "/news",
    "/help",
    "/pollen",
    "/keys",
    "/models",
    "/agents",
    "/my-models",
    "/sandboxes",
    "/quests",
    "/activity",
    "/media",
    "/account",
] as const;

export const websitePages = [
    "/",
    "/apps",
    "/community",
    "/play",
    "/privacy",
    "/refunds",
    "/subprocessors",
    "/terms",
] as const;

// Traffic reports include visits to the website documentation redirect.
const websiteTrafficPages = [...websitePages, "/docs"];

export const trafficPages = {
    "pollinations.ai": websiteTrafficPages,
    "www.pollinations.ai": websiteTrafficPages,
    "enter.pollinations.ai": enterPages,
};
