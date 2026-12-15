const { readApps } = require("../app.js");

const CATEGORIES = new Set([
    "image",
    "video_audio",
    "writing",
    "chat",
    "games",
    "learn",
    "bots",
    "build",
    "business",
]);

// The form's platforms; a subset of APP_PLATFORMS in
// pollinations.ai/src/routes/-app-search.ts.
const PLATFORMS = new Set([
    "web",
    "android",
    "ios",
    "desktop",
    "cli",
    "discord",
    "telegram",
    "browser-ext",
    "library",
    "api",
]);

const CATEGORY_EMOJI = {
    image: "🖼️",
    video_audio: "🎬",
    writing: "✍️",
    chat: "💬",
    games: "🎮",
    learn: "📚",
    bots: "🤖",
    build: "🛠️",
    business: "💼",
};

function clean(value, maxLength = 200) {
    if (!value || value === "_No response_") return "";
    return String(value)
        .replace(/[|`<>]/g, " ")
        .replace(/\p{Cc}/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
}

function section(body, label) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const headingRe = new RegExp(`^### ${escaped}[ \\t]*$`, "i");
    const lines = String(body || "").split(/\r?\n/);

    // Track fenced code blocks so a `### ` line inside a fence is treated as
    // content rather than the start of the next form field.
    const fenceMarker = (line) => line.match(/^ {0,3}(`{3,}|~{3,})/);

    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
        const marker = fenceMarker(lines[i]);
        if (!inFence) {
            if (marker) {
                inFence = true;
                fenceChar = marker[1][0];
                fenceLen = marker[1].length;
                continue;
            }
            if (headingRe.test(lines[i])) {
                start = i;
                break;
            }
        } else if (
            marker &&
            marker[1][0] === fenceChar &&
            marker[1].length >= fenceLen &&
            lines[i].slice(marker[0].length).trim() === ""
        ) {
            inFence = false;
            fenceChar = "";
            fenceLen = 0;
        }
    }
    if (start === -1) return "";

    inFence = false;
    fenceChar = "";
    fenceLen = 0;
    const content = [];
    for (let i = start + 1; i < lines.length; i++) {
        const marker = fenceMarker(lines[i]);
        if (!inFence) {
            if (marker) {
                inFence = true;
                fenceChar = marker[1][0];
                fenceLen = marker[1].length;
                content.push(lines[i]);
                continue;
            }
            if (/^### /.test(lines[i])) break;
            content.push(lines[i]);
        } else {
            content.push(lines[i]);
            if (
                marker &&
                marker[1][0] === fenceChar &&
                marker[1].length >= fenceLen &&
                lines[i].slice(marker[0].length).trim() === ""
            ) {
                inFence = false;
                fenceChar = "";
                fenceLen = 0;
            }
        }
    }
    return content.join("\n").trim();
}

// A horizontal rule is layout, not a value: an empty field followed by one used to
// parse as "---" and fail validation. Markdown allows ---, *** and ___ with spaces.
function isSeparator(text) {
    return /^([-*_])\1{2,}$/.test(text.replace(/\s+/g, ""));
}

// Single-line fields: ignore notes or footers added below the value. A rule where the
// value should be means the field was left empty, so stop rather than take the note below it.
function line(body, label) {
    for (const candidate of section(body, label).split(/\r?\n/)) {
        if (!candidate.trim()) continue;
        return isSeparator(candidate) ? "" : candidate;
    }
    return "";
}

function normalizeUrl(value) {
    const input = clean(value, 500);
    if (!input) return "";
    try {
        const url = new URL(input);
        if (!["http:", "https:"].includes(url.protocol)) return "";
        url.hash = "";
        return url.toString().replace(/\/$/, "");
    } catch {
        return "";
    }
}

function normalizeLanguage(value) {
    const language = clean(value, 15) || "en";
    return /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(language) ? language : "";
}

// Accept GitHub uploads and raw repository images in Markdown, HTML or plain text.
function parseScreenshotUrl(value) {
    for (const candidate of value.match(/https:\/\/[^\s<>"')]+/g) || []) {
        try {
            const url = new URL(candidate);
            if (url.username || url.password || url.port) continue;
            const attachment =
                url.hostname === "github.com" &&
                /^\/user-attachments\/(?:assets|files)\/[^/]+/.test(
                    url.pathname,
                );
            const repositoryImage =
                url.hostname === "raw.githubusercontent.com" &&
                /^\/[^/]+\/[^/]+\/[^/]+\/.+/.test(url.pathname);
            if (attachment || repositoryImage) return url.href;
        } catch {
            // Ignore malformed links and continue looking for a supported image.
        }
    }
    return "";
}

function parseSubmission(body) {
    const name = clean(line(body, "App Name"), 80);
    // Read up to 2000 characters so the length error can quote the real length.
    const description = clean(section(body, "App Description"), 2000);
    const appUrl = normalizeUrl(line(body, "App URL"));
    const repoUrl = normalizeUrl(line(body, "GitHub Repository URL"));
    const category = clean(line(body, "App Category"), 30).toLowerCase();
    const platform = clean(line(body, "Platform"), 30).toLowerCase();
    const language = normalizeLanguage(line(body, "App Language"));
    const discord = clean(line(body, "Discord Username"), 80);
    // A trailing separator is not a value. `### Quest\n\n---\n\nnotes` used to
    // parse as quest "---" and reject the submission, because `line()` returns
    // the first non-empty line of the section and the horizontal rule is one.
    const quest = clean(line(body, "Quest"), 20).replace(/^#\s*/, "");
    const screenshotUrl = parseScreenshotUrl(section(body, "Screenshot"));

    return {
        name,
        description,
        appUrl,
        repoUrl,
        category,
        language,
        discord,
        quest,
        screenshotUrl,
        platform,
        emoji: CATEGORY_EMOJI[category] || "🚀",
    };
}

// The name and description go into the auto-merged catalog PR's title, body and
// commit, where GitHub reads "Fixes #123" as an order to close issue #123.
const CLOSING_REFERENCE =
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s*(?:[\w.-]+\/[\w.-]+#\d|#\d|gh-\d|https:\/\/github\.com\/)/i;

function validateSubmission(submission) {
    const errors = [];
    for (const [field, value] of [
        ["App Name", submission.name],
        ["App Description", submission.description],
    ]) {
        if (CLOSING_REFERENCE.test(value))
            errors.push(
                `${field} can't contain an issue-closing phrase such as "fixes #123"; reword it.`,
            );
    }
    if (!submission.name) errors.push("App Name is required.");
    if (submission.description.length < 20)
        errors.push(
            "App Description must explain what the app does and how it uses Pollinations.",
        );
    if (submission.description.length > 200)
        errors.push(
            `App Description is ${submission.description.length} characters; the catalog shows 200. Shorten it.`,
        );
    if (!submission.appUrl && !submission.repoUrl)
        errors.push(
            "Provide a valid public App URL, a GitHub Repository URL, or both.",
        );
    if (!submission.screenshotUrl)
        errors.push(
            "Screenshot needs a supported GitHub image URL: upload an image in the Screenshot field or link to a raw.githubusercontent.com repository image.",
        );
    if (!CATEGORIES.has(submission.category))
        errors.push("App Category must be selected from the submission form.");
    if (!PLATFORMS.has(submission.platform))
        errors.push("Platform must be selected from the submission form.");
    if (!submission.language)
        errors.push(
            "App Language must be an ISO language code such as en or pt-BR.",
        );
    if (
        submission.repoUrl &&
        !/^https:\/\/github\.com\/[^/]+\/[^/]+/i.test(submission.repoUrl)
    )
        errors.push("GitHub Repository URL must point to a GitHub repository.");
    if (submission.quest && !/^\d+$/.test(submission.quest))
        errors.push("Quest must be a quest issue number such as #15600.");
    return errors;
}

function normalizeComparable(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/\.git$/, "")
        .replace(/\/$/, "");
}

function findCatalogDuplicate(
    submission,
    apps = readApps(),
    githubUserId = "",
) {
    const appUrl = normalizeComparable(submission.appUrl);
    const repoUrl = normalizeComparable(submission.repoUrl);
    const name = normalizeComparable(submission.name);
    return apps.find((app) => {
        return (
            (appUrl && normalizeComparable(app.url) === appUrl) ||
            (repoUrl && normalizeComparable(app.repositoryUrl) === repoUrl) ||
            (name &&
                githubUserId &&
                normalizeComparable(app.name) === name &&
                String(app.githubUserId) === String(githubUserId))
        );
    });
}

function buildApp(submission, metadata) {
    return {
        emoji: submission.emoji,
        name: submission.name,
        url: submission.appUrl || null,
        description: submission.description,
        language: submission.language,
        category: submission.category,
        platform: submission.platform,
        githubUsername: metadata.githubUsername,
        githubUserId: String(metadata.githubUserId),
        repositoryUrl: submission.repoUrl || null,
        repositoryStars: null,
        discordUsername: submission.discord || null,
        other: null,
        submittedDate: metadata.submittedDate,
        issueUrl: metadata.issueUrl,
        approvedDate: metadata.approvedDate,
        byop: false,
        requests24h: 0,
    };
}

module.exports = {
    buildApp,
    findCatalogDuplicate,
    parseSubmission,
    validateSubmission,
};
