import { z } from "zod";

const CRAWLERS = [
    [/Googlebot(?:-(?:Image|Video|News))?\/([\d.]+)/i, "Googlebot"],
    [/bingbot\/([\d.]+)/i, "Bingbot"],
    [/DuckDuckBot\/([\d.]+)/i, "DuckDuckBot"],
    [/Baiduspider(?:\/([\d.]+))?/i, "Baiduspider"],
    [/YandexBot\/([\d.]+)/i, "YandexBot"],
    [/Applebot\/([\d.]+)/i, "Applebot"],
    [/Twitterbot\/([\d.]+)/i, "Twitterbot"],
    [/facebookexternalhit\/([\d.]+)/i, "facebookexternalhit"],
    [/Discordbot\/([\d.]+)/i, "Discordbot"],
    [/Slackbot(?:-LinkExpanding)?(?:\/([\d.]+))?/i, "Slackbot"],
    [/TelegramBot(?:\s*\(like TelegramBot\))?(?:\/([\d.]+))?/i, "TelegramBot"],
    [/AhrefsBot\/([\d.]+)/i, "AhrefsBot"],
    [/SemrushBot\/([\d.]+)/i, "SemrushBot"],
    [/Amazonbot\/([\d.]+)/i, "Amazonbot"],
    [/GPTBot\/([\d.]+)/i, "GPTBot"],
    [/ClaudeBot\/([\d.]+)/i, "ClaudeBot"],
];

const CLIENTS = [
    [/^curl\/([\d.]+)/i, "curl"],
    [/^Wget\/([\d.]+)/i, "Wget"],
    [/^python-requests\/([\d.]+)/i, "python-requests"],
    [/^python-urllib\/([\d.]+)/i, "python-urllib"],
    [/^Go-http-client\/([\d.]+)/i, "Go-http-client"],
    [/^okhttp\/([\d.]+)/i, "OkHttp"],
    [/^node-fetch\/([\d.]+)/i, "node-fetch"],
    [/^undici(?:\/([\d.]+))?/i, "undici"],
    [/^axios\/([\d.]+)/i, "axios"],
    [/^PostmanRuntime\/([\d.]+)/i, "PostmanRuntime"],
    [/^insomnia\/([\d.]+)/i, "Insomnia"],
    [/^HTTPie\/([\d.]+)/i, "HTTPie"],
    [/^libwww-perl\/([\d.]+)/i, "libwww-perl"],
    [/^Apache-HttpClient\/([\d.]+)/i, "Apache-HttpClient"],
];

const BROWSERS = [
    ["Edge", /(?:Edg|EdgA)\/([\d.]+)/, "Blink"],
    ["Edge", /EdgiOS\/([\d.]+)/, "WebKit"],
    ["Edge Legacy", /Edge\/([\d.]+)/, "EdgeHTML"],
    ["Opera", /OPR\/([\d.]+)/, "Blink"],
    ["Samsung Internet", /SamsungBrowser\/([\d.]+)/, "Blink"],
    ["Firefox", /FxiOS\/([\d.]+)/, "WebKit"],
    ["Firefox", /Firefox\/([\d.]+)/, "Gecko"],
    ["Internet Explorer", /MSIE\s+([\d.]+)/, "Trident"],
    ["Internet Explorer", /Trident\/.*?rv:([\d.]+)/, "Trident"],
    ["Chrome", /CriOS\/([\d.]+)/, "WebKit"],
    ["Chrome", /(?:Chrome|Chromium)\/([\d.]+)/, "Blink"],
    ["Safari", /Version\/([\d.]+).*Safari\//, "WebKit"],
];

const WINDOWS_VERSIONS = {
    "10.0": "10 or 11",
    "6.4": "10",
    "6.3": "8.1",
    "6.2": "8",
    "6.1": "7",
    "6.0": "Vista",
    "5.2": "XP x64",
    "5.1": "XP",
    "5.0": "2000",
};

function detectAutomation(ua) {
    for (const [pattern, name] of CRAWLERS) {
        const match = ua.match(pattern);
        if (match) return { name, version: match[1] ?? null, kind: "crawler" };
    }
    // Case-sensitive suffix keeps phone models such as CUBOT out of the bot bucket.
    const generic = ua.match(
        /\b([A-Za-z][A-Za-z0-9_.-]*(?:bot|Bot|spider|Spider|crawler|Crawler|slurp|Slurp))(?:\/([\d.]+))?/,
    );
    if (generic)
        return {
            name: generic[1],
            version: generic[2] ?? null,
            kind: "crawler",
        };
    for (const [pattern, name] of CLIENTS) {
        const match = ua.match(pattern);
        if (match) return { name, version: match[1] ?? null, kind: "cli" };
    }
    return null;
}

function detectBrowser(ua) {
    for (const [name, pattern, engine] of BROWSERS) {
        const match = ua.match(pattern);
        if (!match) continue;
        const version = match[1];
        const major = Number.parseInt(version, 10);
        return {
            browser: {
                name,
                version,
                major: Number.isFinite(major) ? major : null,
            },
            engine,
        };
    }
    return { browser: null, engine: null };
}

function detectOs(ua) {
    if (/Windows Phone/i.test(ua)) {
        const version = ua.match(/Windows Phone(?: OS)?\s*([\d.]+)/i)?.[1];
        return { name: "Windows Phone", version: version ?? null };
    }
    if (/iPhone|iPad|iPod/i.test(ua)) {
        const version = ua
            .match(/CPU (?:iPhone )?OS\s+([\d_]+)/i)?.[1]
            ?.replaceAll("_", ".");
        return { name: "iOS", version: version ?? null };
    }
    const android = ua.match(/Android(?:\s+([\d.]+))?/i);
    if (android) return { name: "Android", version: android[1] ?? null };
    const chromeOs = ua.match(/CrOS\s+\S+\s+([\d.]+)/i);
    if (/CrOS/.test(ua))
        return { name: "ChromeOS", version: chromeOs?.[1] ?? null };
    const windows = ua.match(/Windows NT\s+([\d.]+)/i);
    if (windows)
        return {
            name: "Windows",
            version: WINDOWS_VERSIONS[windows[1]] ?? windows[1],
        };
    const mac = ua.match(/Mac OS X(?:\s+([\d_]+))?/i);
    if (mac)
        return {
            name: "macOS",
            version: mac[1]?.replaceAll("_", ".") ?? null,
        };
    const linux = ua.match(/(?:Linux|X11)/i);
    if (linux && !/Android/i.test(ua)) return { name: "Linux", version: null };
    const bsd = ua.match(/(FreeBSD|OpenBSD|NetBSD)(?:\s+([\d.]+))?/i);
    if (bsd) return { name: bsd[1], version: bsd[2] ?? null };
    return { name: null, version: null };
}

function androidModel(ua) {
    const inside = ua.match(/Android\s+[\d.]+;\s*([^)]+)\)/i)?.[1];
    if (!inside) return null;
    const parts = inside
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part && !/^wv$/i.test(part));
    if (parts[0] && /^[a-z]{2}[-_][a-z]{2}$/i.test(parts[0])) parts.shift();
    const model = parts
        .join(" ")
        .replace(/\s+Build\/.*$/i, "")
        .trim();
    return model && model !== "K" ? model : null;
}

function androidVendor(model) {
    if (!model) return null;
    if (/^Pixel\b/i.test(model)) return "Google";
    if (/^(?:SM-|GT-)/i.test(model)) return "Samsung";
    if (/^(?:Redmi|POCO|Mi\b|Xiaomi)/i.test(model)) return "Xiaomi";
    if (/^ONEPLUS\b/i.test(model)) return "OnePlus";
    if (/^moto/i.test(model)) return "Motorola";
    if (/^(?:HUAWEI|HONOR)/i.test(model)) return "Huawei";
    if (/^SO-/i.test(model)) return "Sony";
    if (/^LM-/i.test(model)) return "LG";
    return null;
}

function detectDevice(ua, os, automation) {
    if (automation)
        return {
            type: automation.kind === "crawler" ? "crawler" : "cli",
            vendor: null,
            model: null,
        };
    if (/iPad/i.test(ua))
        return { type: "tablet", vendor: "Apple", model: "iPad" };
    if (/iPhone|iPod/i.test(ua))
        return {
            type: "mobile",
            vendor: "Apple",
            model: /iPhone/i.test(ua) ? "iPhone" : "iPod",
        };
    if (os.name === "Android") {
        const model = androidModel(ua);
        return {
            type: /Mobile/i.test(ua) ? "mobile" : "tablet",
            vendor: androidVendor(model),
            model,
        };
    }
    if (os.name === "Windows Phone")
        return { type: "mobile", vendor: "Microsoft", model: null };
    if (/Mobi/i.test(ua)) return { type: "mobile", vendor: null, model: null };
    if (["Windows", "macOS", "Linux", "ChromeOS"].includes(os.name))
        return { type: "desktop", vendor: null, model: null };
    return { type: "unknown", vendor: null, model: null };
}

export function parseUserAgent(userAgent) {
    const automation = detectAutomation(userAgent);
    const { browser, engine } = detectBrowser(userAgent);
    const os = detectOs(userAgent);
    return {
        browser,
        engine,
        os,
        device: detectDevice(userAgent, os, automation),
        automation,
        isBot: automation?.kind === "crawler",
    };
}

export const userAgentTools = [
    [
        "parse_user_agent",
        "Parse a User-Agent header locally with no network calls. Returns browser name/version/major, layout engine, OS and version, device type/vendor/model, and any recognized crawler or command-line HTTP client. User-Agent values are self-reported and can be spoofed, so treat the result as a hint rather than proof of identity.",
        {
            user_agent: z
                .string()
                .trim()
                .min(4)
                .max(1024)
                .regex(
                    /^[\x20-\x7E]+$/,
                    "Use a printable ASCII User-Agent string.",
                )
                .describe("Raw User-Agent header value, printable ASCII only"),
        },
        ({ user_agent }) => parseUserAgent(user_agent),
    ],
];
