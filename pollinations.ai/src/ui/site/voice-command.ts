type RoutePath = "/" | "/play" | "/apps" | "/community";

export type VoiceCommand =
    | { kind: "route"; to: RoutePath }
    | { kind: "legal"; to: "/terms" | "/privacy" }
    | { kind: "external"; href: string }
    | { kind: "scroll"; direction: "up" | "down" };

const DOCS_URL = "https://gen.pollinations.ai/docs";

// Both catalogs are always accepted, so a visitor can say the page name in
// either language regardless of the UI locale.
const ROUTES: ReadonlyArray<{
    to: RoutePath;
    words: readonly string[];
}> = [
    {
        to: "/",
        words: ["home", "hello", "front page", "首页", "主页", "回到首页"],
    },
    {
        to: "/play",
        words: ["play", "playground", "try it", "创作", "体验", "游乐场"],
    },
    { to: "/apps", words: ["apps", "applications", "应用", "应用列表"] },
    { to: "/community", words: ["community", "社区"] },
];

const LEGAL: ReadonlyArray<{
    to: "/terms" | "/privacy";
    words: readonly string[];
}> = [
    { to: "/terms", words: ["terms", "服务条款", "条款"] },
    { to: "/privacy", words: ["privacy", "隐私"] },
];

function normalize(transcript: string) {
    return transcript
        .toLowerCase()
        .replace(/[.,!?;:'"，。！？；：]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

const escapeWord = (word: string) =>
    word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** English needs whole words ("display" is not "play"); Chinese does not. */
function hasWord(spoken: string, word: string) {
    if (/[\u3400-\u9fff]/.test(word)) return spoken.includes(word);
    return new RegExp(`(?:^|\\s)${escapeWord(word)}(?:\\s|$)`).test(spoken);
}

/** Match one spoken phrase to a site action, or null when nothing matches. */
export function matchVoiceCommand(transcript: string): VoiceCommand | null {
    const spoken = normalize(transcript);
    if (!spoken) return null;

    if (
        /(scroll|page)\s*(down|lower)/.test(spoken) ||
        /向下|往下/.test(spoken)
    ) {
        return { kind: "scroll", direction: "down" };
    }
    if (
        /(scroll|page)\s*(up|higher)/.test(spoken) ||
        /向上|往上/.test(spoken)
    ) {
        return { kind: "scroll", direction: "up" };
    }
    if (
        /\b(docs|documentation|api docs)\b/.test(spoken) ||
        /文档/.test(spoken)
    ) {
        return { kind: "external", href: DOCS_URL };
    }

    for (const route of ROUTES) {
        if (route.words.some((word) => hasWord(spoken, word))) {
            return { kind: "route", to: route.to };
        }
    }
    for (const legal of LEGAL) {
        if (legal.words.some((word) => hasWord(spoken, word))) {
            return { kind: "legal", to: legal.to };
        }
    }
    return null;
}
