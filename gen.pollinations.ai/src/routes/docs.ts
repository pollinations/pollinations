import { Scalar } from "@scalar/hono-api-reference";
import { getPublicOrigin, getPublicUrl } from "@shared/public-origin.ts";
import { isIsolatedStaging, STAGING_WORKERS } from "@shared/public-urls.ts";
import { ELEVENLABS_VOICES } from "@shared/registry/audio.ts";
import { EMBEDDING_SERVICES } from "@shared/registry/embeddings.ts";
import { getImageModelIds, getVideoModelIds } from "@shared/registry/image.ts";
import { getModel3dModelsInfo } from "@shared/registry/model-info.ts";
import { OCR_SERVICES } from "@shared/registry/ocr.ts";
import {
    DEFAULT_REALTIME_MODEL,
    REALTIME_MODEL_NAMES,
} from "@shared/registry/realtime.ts";
import {
    getRegistryModelDefinition,
    getVisibleAudioModels,
    getVisibleImageModels,
    getVisibleTextModels,
} from "@shared/registry/registry.ts";
import {
    isPublicEnterPath,
    isPublicQuestCatalogPath,
    isX402KeyPath,
    publicEnterPath,
} from "@shared/utils/public-docs.ts";
import type { Context } from "hono";
import { Hono, type MiddlewareHandler } from "hono";
import { generateSpecs } from "hono-openapi";
import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { stringify as yamlStringify } from "yaml";
import type { Env } from "@/env.ts";
import { acceptsMarkdown } from "@/middleware/agent-discovery.ts";
import LOGO_WHITE_SVG from "../../../packages/ui/src/brand/lockup-horizontal-white.svg?raw";
import BRAND_MARK_SVG from "../../../packages/ui/src/brand/mark.svg?raw";
import { authenticateDocsRequest } from "../docs-client/request-auth.ts";
import {
    saveDocsReturn,
    takeDocsReturn,
} from "../docs-client/sign-in-return.ts";
import { CODE_SAMPLES, RESPONSE_EXAMPLES } from "./docs-samples.ts";
import {
    API_REFERENCE_CUSTOM_CSS,
    POLLINATIONS_DOCS_CSS,
} from "./docs-styles.ts";
import {
    injectDocsSocialHead,
    SEO_DESCRIPTION,
    SEO_PATH,
    SEO_TITLE,
} from "./seo.ts";

// Same amber favicon as gen.pollinations.ai/public/favicon-32x32.png. Scalar
// needs this as a data URI, while conventional browser/favicon URLs are served
// from gen.pollinations.ai/public.
const FAVICON_DATA_URI =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAEs0lEQVR4nM1Xa2hcVRBeH9Va37ZWxUfVKrWivyqCjx+KxHeLiFURoSo2pjkzmyY1FEWMtkqVoKL1WSvoD0H9U/FR8Fm1PqJGYpO9M7uJJTaCVqXU+raWfnLmnGx29+7GJGuLBy6cvefcM3Nmvu+b2UymjgFxZ0H5pnrOmPBAnk6A8PdQ+ht5vnj3Gu9pOQRCAuU1ULodQtug7vTdY3xdx94QfhPCn6O7cYq9U3oaSl8j13zkrndA6QEobSo1hu7GSVB6D0IfeQd3oXE+23JeoDNTa73ZI6C0GUKtdRqhzVBGxfMbxK2Hcg5Cz9T+1t0CoR+h/BaUtlY5B/+aJtgt2KGw+ET080xodg7UnQehR8Ih1AVxU1Pf5ZoPgNLrtkfoZYhrCN/aMws5PnXsDihflXqfZC+A0l+WZ+EvvMEyDAi9C6UeCPdC+LbU90Ot+9XngLrroDyEjY0HRwquHFnjuwyY4qZCeBWEH/7vHcjT9RAaDPPsuVDebmny4BP6HcJzbU34CSg9VD1FNRxAd+MUr2YQXgqlXyH8EhK+GYWW2SURmAfhn0oc7YLwnVDX4iNSfC+81kek+DvJngxtvhHKDwZ88L0QuqyYQgg/aUaVf4Hyx3FegPJARG4O6prstuEGJ8XvlkJ4HYRe8YcWRUppC/I0H0ILIbQhAtfT87M47zHlFP4DSs/6/K22jVFAoPwalFfYvEDHeEBB6AdzSuhPCC+PDswNEswFJHRNeOcuj05/F2l4v68ZIW18ta8dNsf8vUy4EvdiBrnscZZDdfPCIZSFUl85LtoPDLk1im1DsvgoCF9Y5LY3HG7fXULDMqoaOBN+PuLpHBM04dOG83m3oTjfNg0DTdMtPOIa0gB1TRDeGSjnLio6kKdLINQZQ3wHkNkjrZImZg0RjANQerQUhJMsn+rex+CCyXaYUB4FOijlhHBbNJSUKNyaePPO1H507GkR8eqY69gHSm9Yyr9csn/5Rn97z++EP0TfomMNNF5+823T0pGIBksfXyErb24G+TlPX1NDq6I06M+vPNMGcq2HQfkDazQCJT8JAKR2X+/Nyd5Fh9rc53DE+A6oO8PWvBjl6ZTAAlYIbQyMoUFT0ELr0ZnRBqy08q0Q+hlCX1nuqhWVsT4JfROFajkKtO+oxksH+vnw6PmnZbcN+d9SEf6dkaql73ZY0+JpPNA0PVPPgOWy5XgkzTOMkh7pJlzUHYuTF5V2S4EXLL9vcMHkuowODw+swFtmExafR288yV4K5Reg/JivHUFLDDP3WDn3HXMFKMc9YJrg1gddMCl9FcrLhlEcHAh8ti5ZeYUpadi7HcLveGBP3AGht+1WNUpojMDKqmtBYTd4DZiY8ULLbANXP8+suWcUB8J6do6dUYv3tUZUr8djGK+tnR5f7airlgEkdEVgCK8aHwXVo9x9G7sbn/8rUw4q9QVAUpdpe4UBKJ9v1TP8Z9hUTaZrO+DlWLgtHmRIT+XXRKZ5Rmi1vE5kZ5XtCWxYGy90g+8rxvvnoz/2elv9AWXrvvR6hQvOrfadUmmTOtIbWHOzzKKl9NTYHRiyW90XOiS3pBqffS2PVW5NtT8qMQoLY/XrrHTwfzP+AT7xZOU9QGoaAAAAAElFTkSuQmCC";

import COMMUNITY_MODELS_MD from "../../../BRING_YOUR_OWN_MODEL.md?raw";
import POLLINATIONS_PAY_MD from "../../../BRING_YOUR_OWN_POLLEN.md?raw";
import AGENTS_MD from "../../../BUILD_YOUR_OWN_AGENT.md?raw";
import CODING_HARNESSES_MD from "../../../CODING_HARNESSES.md?raw";
import CLI_README from "../../../packages/polli-cli/README.md?raw";
import CLI_SKILL from "../../../packages/polli-cli/SKILL.md?raw";
import CLI_TASKS from "../../../packages/polli-cli/TASKS.md?raw";
import MODEL3D_GENERATION_MD from "../docs/3d-generation.md?raw";
import ACCOUNT_MD from "../docs/account.md?raw";
import ASYNC_JOBS_MD from "../docs/async-jobs.md?raw";
import AUDIO_GENERATION_MD from "../docs/audio-generation.md?raw";
import AUTHENTICATION_MD from "../docs/authentication.md?raw";
import EMBEDDINGS_MD from "../docs/embeddings.md?raw";
import ERRORS_MD from "../docs/errors.md?raw";
import IMAGE_GENERATION_MD from "../docs/image-generation.md?raw";
import INTRODUCTION_MD from "../docs/introduction.md?raw";
import MCP_MD from "../docs/mcp.md?raw";
import MEDIA_STORAGE_MD from "../docs/media-storage.md?raw";
import MODELS_MD from "../docs/models.md?raw";
import OCR_MD from "../docs/ocr.md?raw";
import PUBLIC_STATS_MD from "../docs/public-stats.md?raw";
import QUICK_START_MD from "../docs/quick-start.md?raw";
import SAFETY_MD from "../docs/safety.md?raw";
import SANDBOXES_MD from "../docs/sandboxes.md?raw";
import SANDBOXES_API_MD from "../docs/sandboxes-api.md?raw";
import SITES_MD from "../docs/sites.md?raw";
import TEXT_GENERATION_MD from "../docs/text-generation.md?raw";
import VIDEO_GENERATION_MD from "../docs/video-generation.md?raw";
import X402_PREPAID_KEYS_MD from "../docs/x402-prepaid-keys.md?raw";

type OpenApiSchema = Record<string, unknown>;

const DOC_TAGS = {
    quickStart: "Quick Start",
    authentication: "Authentication",
    x402PrepaidKeys: "x402 Prepaid Keys",
    userWallets: "Pollinations Pay",
    publishModel: "Publish a Model",
    communityModels: "Community Models",
    publishAgent: "Publish an Agent",
    communityAgents: "Community Agents",
    cli: "CLI",
    codingHarnesses: "Coding Harnesses",
    mcpServers: "MCP Servers",
    sandboxes: "Sandboxes",
    sandboxesApi: "Sandboxes API",
    sites: "Sites",
    errors: "Errors",
    safety: "Safety",
    text: "Text",
    image: "Image",
    video: "Video",
    jobs: "Jobs",
    realtime: "Realtime",
    model3d: "3D",
    audio: "Audio",
    embeddings: "Embeddings",
    ocr: "OCR",
    models: "Models",
    quests: "Quests",
    mediaStorage: "Media Storage",
    account: "Account",
    publicStats: "Public Stats",
} as const;

const LEGACY_DOC_TAGS: Record<string, string> = {
    "🚀 Quick Start": DOC_TAGS.quickStart,
    "🔐 Authentication": DOC_TAGS.authentication,
    "🌸 BYOP": DOC_TAGS.userWallets,
    "🖥 CLI": DOC_TAGS.cli,
    "🔌 MCP Server": DOC_TAGS.mcpServers,
    "❌ Errors": DOC_TAGS.errors,
    "🛡️ Safety": DOC_TAGS.safety,
    "✍️ Text": DOC_TAGS.text,
    "🖼️ Image": DOC_TAGS.image,
    "🎬 Video": DOC_TAGS.video,
    "🧰 Jobs": DOC_TAGS.jobs,
    "🎙️ Realtime": DOC_TAGS.realtime,
    "🧊 3D": DOC_TAGS.model3d,
    "🔊 Audio": DOC_TAGS.audio,
    "🔢 Embeddings": DOC_TAGS.embeddings,
    "📄 OCR": DOC_TAGS.ocr,
    "🤖 Models": DOC_TAGS.models,
    "📦 Media Storage": DOC_TAGS.mediaStorage,
    "📊 Public Stats": DOC_TAGS.publicStats,
    "media.pollinations.ai": DOC_TAGS.mediaStorage,
};

const docsIcon = (body: string): string =>
    `<svg class="ph-doc-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const terminalIcon = docsIcon(
    '<polyline points="4 8 8 12 4 16" /><line x1="12" y1="20" x2="20" y2="20" />',
);

const DOC_TAG_ICON_HTML: Record<string, string> = {
    Introduction: docsIcon(
        '<path d="M12 7v14" /><path d="M3 3h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5v17h-5a4 4 0 0 0-4 1 4 4 0 0 0-4-1H3z" />',
    ),
    [DOC_TAGS.quickStart]: docsIcon(
        '<path d="M7 20h10" /><path d="M10 20c5.5-2.5.8-6.4 3-10" /><path d="M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z" /><path d="M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z" />',
    ),
    [DOC_TAGS.authentication]: docsIcon(
        '<rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />',
    ),
    [DOC_TAGS.x402PrepaidKeys]: docsIcon(
        '<rect x="3" y="7" width="18" height="10" rx="2" /><path d="M7 12h10" /><path d="m13 9 3 3-3 3" />',
    ),
    [DOC_TAGS.userWallets]: docsIcon(
        '<path d="M3 7a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v2H5a2 2 0 0 0-2 2V7Z" /><path d="M3 11a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6Z" /><circle cx="17" cy="14" r="1.25" fill="currentColor" />',
    ),
    [DOC_TAGS.communityModels]: docsIcon(
        '<path d="M9 3h6" /><path d="M10 3v6.5L4.5 18a2 2 0 0 0 1.7 3h11.6a2 2 0 0 0 1.7-3L14 9.5V3" /><path d="M7 14h10" />',
    ),
    [DOC_TAGS.publishModel]: docsIcon(
        '<path d="M9 3h6" /><path d="M10 3v6.5L4.5 18a2 2 0 0 0 1.7 3h11.6a2 2 0 0 0 1.7-3L14 9.5V3" /><path d="M7 14h10" />',
    ),
    [DOC_TAGS.communityAgents]: docsIcon(
        '<rect x="4" y="7" width="16" height="13" rx="2" /><path d="M9 3h6" /><path d="M12 3v4" /><circle cx="9" cy="13" r="1" fill="currentColor" /><circle cx="15" cy="13" r="1" fill="currentColor" /><path d="M9 17h6" />',
    ),
    [DOC_TAGS.publishAgent]: docsIcon(
        '<rect x="4" y="7" width="16" height="13" rx="2" /><path d="M9 3h6" /><path d="M12 3v4" /><circle cx="9" cy="13" r="1" fill="currentColor" /><circle cx="15" cy="13" r="1" fill="currentColor" /><path d="M9 17h6" />',
    ),
    [DOC_TAGS.cli]: terminalIcon,
    [DOC_TAGS.codingHarnesses]: docsIcon(
        '<path d="M4 7h16" /><path d="M4 17h16" /><circle cx="9" cy="7" r="2" fill="currentColor" /><circle cx="15" cy="17" r="2" fill="currentColor" />',
    ),
    [DOC_TAGS.mcpServers]: docsIcon(
        '<rect x="2" y="7" width="8" height="10" rx="1.5" /><rect x="14" y="7" width="8" height="10" rx="1.5" /><path d="M10 12h4" />',
    ),
    [DOC_TAGS.sandboxes]: terminalIcon,
    [DOC_TAGS.sandboxesApi]: terminalIcon,
    [DOC_TAGS.sites]: docsIcon(
        '<circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18" />',
    ),
    [DOC_TAGS.errors]: docsIcon('<path d="M18 6 6 18M6 6l12 12" />'),
    [DOC_TAGS.safety]: docsIcon('<polyline points="20 6 9 17 4 12" />'),
    [DOC_TAGS.text]: docsIcon(
        '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />',
    ),
    [DOC_TAGS.image]: docsIcon(
        '<rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-5-5L5 21" />',
    ),
    [DOC_TAGS.video]: docsIcon(
        '<path d="m22 8-6 4 6 4V8z" /><rect x="2" y="6" width="14" height="12" rx="2" />',
    ),
    [DOC_TAGS.jobs]: docsIcon(
        '<path d="M3 6h18v15H3z" /><path d="M8 6V3h8v3" /><path d="M3 12h18" />',
    ),
    [DOC_TAGS.realtime]: docsIcon(
        '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><path d="M12 19v3" />',
    ),
    [DOC_TAGS.model3d]: docsIcon(
        '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" /><path d="m3.3 7 8.7 5 8.7-5" /><path d="M12 22V12" />',
    ),
    [DOC_TAGS.audio]: docsIcon(
        '<path d="M11 5 6 9H2v6h4l5 4z" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" />',
    ),
    [DOC_TAGS.embeddings]: docsIcon(
        '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />',
    ),
    [DOC_TAGS.ocr]: docsIcon(
        '<path d="M21 12c0 3.87-4.03 7-9 7s-9-3.13-9-7 4.03-7 9-7 9 3.13 9 7z" /><rect x="3" y="12" width="18" height="3" />',
    ),
    [DOC_TAGS.models]: docsIcon(
        '<path d="M9 3h6" /><path d="M10 3v6.5L4.5 18a2 2 0 0 0 1.7 3h11.6a2 2 0 0 0 1.7-3L14 9.5V3" /><path d="M7 14h10" />',
    ),
    [DOC_TAGS.quests]: docsIcon(
        '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z" /><path d="M20 3v4" /><path d="M22 5h-4" /><path d="M4 17v2" /><path d="M5 18H3" />',
    ),
    [DOC_TAGS.mediaStorage]: docsIcon(
        '<ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" />',
    ),
    [DOC_TAGS.account]: docsIcon(
        '<circle cx="7.5" cy="15.5" r="5.5" /><path d="m21 2-9.6 9.6" /><path d="m15.5 7.5 3 3L22 7l-3-3" />',
    ),
    [DOC_TAGS.publicStats]: docsIcon(
        '<polyline points="3 17 9 11 13 15 21 7" /><polyline points="15 7 21 7 21 13" />',
    ),
};

// Support stays available before sign-in; the avatar links to the dashboard.
const DOCS_MENU_LINKS = [
    {
        href: "https://discord.com/channels/885844321461485618/889573359111774329",
        label: "Need help?",
        icon: "discord",
    },
    {
        href: "https://github.com/pollinations/pollinations/issues",
        label: "Found a bug?",
        icon: "bug",
    },
];

const DOCS_SUPPORT_ICONS: Record<string, string> = {
    discord: `<svg class="ph-doc-icon" aria-hidden="true" viewBox="0 0 24 24"><path fill="currentColor" d="M20.32 4.37A19.8 19.8 0 0 0 15.36 2.83a.07.07 0 0 0-.08.04c-.21.38-.45.88-.62 1.27a18.27 18.27 0 0 0-5.52 0 12.84 12.84 0 0 0-.63-1.27.08.08 0 0 0-.08-.04A19.74 19.74 0 0 0 3.47 4.37a.07.07 0 0 0-.03.03C.31 9.07-.55 13.61-.13 18.1a.08.08 0 0 0 .03.06 19.9 19.9 0 0 0 6.08 3.07.08.08 0 0 0 .09-.03c.47-.64.88-1.31 1.24-2.02a.08.08 0 0 0-.04-.1 13.08 13.08 0 0 1-1.9-.91.08.08 0 0 1-.01-.13c.13-.1.25-.2.37-.29a.07.07 0 0 1 .08-.01 14.24 14.24 0 0 0 12.38 0 .07.07 0 0 1 .08.01c.12.1.25.2.38.3a.08.08 0 0 1-.01.12 12.22 12.22 0 0 1-1.9.9.08.08 0 0 0-.04.11c.36.7.77 1.38 1.23 2.02a.08.08 0 0 0 .1.03 19.84 19.84 0 0 0 6.08-3.07.08.08 0 0 0 .03-.05c.5-5.2-.84-9.7-3.77-13.71a.06.06 0 0 0-.03-.03ZM8.02 15.37c-1.18 0-2.16-1.08-2.16-2.4 0-1.32.96-2.4 2.16-2.4 1.2 0 2.18 1.09 2.16 2.4 0 1.32-.96 2.4-2.16 2.4Zm7.96 0c-1.18 0-2.16-1.08-2.16-2.4 0-1.32.96-2.4 2.16-2.4 1.2 0 2.18 1.09 2.16 2.4 0 1.32-.95 2.4-2.16 2.4Z" /></svg>`,
    bug: docsIcon(
        '<path d="m8 2 1.9 1.9M14.1 3.9 16 2" /><path d="M9 7V6a3 3 0 0 1 6 0v1" /><path d="M12 20c-3.3 0-6-2.7-6-6v-3a6 6 0 0 1 12 0v3c0 3.3-2.7 6-6 6Z" /><path d="M12 20v-9M6.5 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M17.5 9C19.4 8.8 21 7.1 21 5M18 13h4M21 21c0-2.1-1.7-3.9-3.8-4" />',
    ),
};

const DOCS_SUPPORT_LINKS_HTML = `<nav class="ph-docs-links" aria-label="Support">${DOCS_MENU_LINKS.map(
    ({ href, label, icon }) =>
        `<a class="ph-docs-link" href="${href}" target="_blank" rel="noopener noreferrer">${DOCS_SUPPORT_ICONS[icon]}<span>${label}</span>${docsIcon('<path d="M7 17 17 7M9 7h8v8" />').replace('class="ph-doc-icon"', 'class="ph-doc-icon ph-docs-link-arrow"')}</a>`,
).join("")}</nav>`;

const DOC_TAG_NAV_ICON_HTML: Record<string, string> = Object.fromEntries(
    Object.entries(DOC_TAG_ICON_HTML).map(([tag, icon]) => [
        tag,
        icon.replace(
            'class="ph-doc-icon"',
            'class="ph-doc-icon ph-doc-nav-icon"',
        ),
    ]),
);

const CLI_DOCS = CLI_README.replace(/^# .*\n+/, "").trim();

// Strip the leading H1/H2 heading line so the markdown can be embedded under
// a Scalar tag (which already renders its own title) without double headings.
const stripLeadingHeading = (md: string) =>
    md.replace(/^#{1,2}\s.*\n+/, "").trim();

const MCP_DOCS = stripLeadingHeading(MCP_MD.trim());
const SANDBOXES_DOCS = stripLeadingHeading(SANDBOXES_MD.trim());
const SITES_DOCS = stripLeadingHeading(SITES_MD.trim());
const USER_WALLETS_DOCS = stripLeadingHeading(POLLINATIONS_PAY_MD.trim());
const PUBLISH_MODEL_DOCS = stripLeadingHeading(COMMUNITY_MODELS_MD.trim());
const PUBLISH_AGENT_DOCS = stripLeadingHeading(AGENTS_MD.trim());
const CODING_HARNESSES_DOCS = stripLeadingHeading(CODING_HARNESSES_MD.trim());

// Dynamic registry values get injected into the markdown via {{PLACEHOLDER}}
// substitution. The placeholders live in the .md files so the prose stays in
// markdown but the model lists update automatically as the registry changes.
const interpolate = (md: string, vars: Record<string, string>): string =>
    md.replace(/\{\{(\w+)\}\}/g, (m, key) => vars[key] ?? m);

const INTRODUCTION_DOCS = INTRODUCTION_MD.trim();
const QUICK_START_DOCS = QUICK_START_MD.trim();
const AUTHENTICATION_DOCS = AUTHENTICATION_MD.trim();
const X402_PREPAID_KEYS_DOCS = X402_PREPAID_KEYS_MD.trim();
const MODELS_DOCS = MODELS_MD.trim();
const MEDIA_STORAGE_DOCS = MEDIA_STORAGE_MD.trim();
const ACCOUNT_DOCS = ACCOUNT_MD.trim();
const ASYNC_JOBS_DOCS = ASYNC_JOBS_MD.trim();
const PUBLIC_STATS_DOCS = PUBLIC_STATS_MD.trim();
const SAFETY_DOCS = SAFETY_MD.trim();
const ERRORS_DOCS = ERRORS_MD.trim();
const visibleImageIds = new Set<string>(getVisibleImageModels());
const imageModelDisplayNames = getImageModelIds()
    .filter((id) => visibleImageIds.has(id))
    .join(", ");

const videoModelDisplayNames = getVideoModelIds()
    .filter((id) => visibleImageIds.has(id))
    .join(", ");

const textModelDisplayNames = getVisibleTextModels()
    .filter((id) => {
        const endpoints = getRegistryModelDefinition(id).supportedEndpoints;
        return !endpoints || endpoints.includes("/v1/chat/completions");
    })
    .join(", ");
const audioModelDisplayNames = getVisibleAudioModels().join(", ");
const embeddingModelDisplayNames = Object.keys(EMBEDDING_SERVICES).join(", ");
const realtimeModelDisplayNames = REALTIME_MODEL_NAMES.join(", ");
const model3dModelDisplayNames = getModel3dModelsInfo()
    .map((model) => model.name)
    .join(", ");
const ocrModelDisplayNames = Object.keys(OCR_SERVICES).join(", ");
// Substitute live registry values into the section markdown.
const MODEL_VARS: Record<string, string> = {
    TEXT_MODELS: textModelDisplayNames,
    IMAGE_MODELS: imageModelDisplayNames,
    VIDEO_MODELS: videoModelDisplayNames,
    REALTIME_MODELS: realtimeModelDisplayNames,
    "3D_MODELS": model3dModelDisplayNames,
    AUDIO_MODELS: audioModelDisplayNames,
    EMBEDDING_MODELS: embeddingModelDisplayNames,
    OCR_MODELS: ocrModelDisplayNames,
    ELEVENLABS_VOICES: ELEVENLABS_VOICES.join(", "),
};

const TEXT_GENERATION_DOCS = interpolate(TEXT_GENERATION_MD.trim(), MODEL_VARS);
const IMAGE_GENERATION_DOCS = interpolate(
    IMAGE_GENERATION_MD.trim(),
    MODEL_VARS,
);
const VIDEO_GENERATION_DOCS = interpolate(
    VIDEO_GENERATION_MD.trim(),
    MODEL_VARS,
);
const AUDIO_GENERATION_DOCS = interpolate(
    AUDIO_GENERATION_MD.trim(),
    MODEL_VARS,
);
const MODEL3D_GENERATION_DOCS = interpolate(
    MODEL3D_GENERATION_MD.trim(),
    MODEL_VARS,
);
const REALTIME_DOCS = [
    "## Realtime",
    "",
    "OpenAI-compatible Realtime WebSocket for voice, multimodal, and transcription sessions.",
    "",
    "| Endpoint | Description |",
    "|----------|-------------|",
    `| \`GET /realtime\` | Pollinations Realtime session (\`model=${DEFAULT_REALTIME_MODEL}\`) |`,
    `| \`GET /v1/realtime\` | WebSocket Realtime session (\`model=${DEFAULT_REALTIME_MODEL}\`) |`,
    "",
    "Server clients can authenticate with `Authorization: Bearer <key>`. Browser WebSocket clients pass their user-authorized secret key (`sk_`) in `?key=`.",
    "",
    "The handshake checks the account balance and key budget. For token-priced models, the estimate uses the model’s seven-day median price for successful billed sessions when available, plus any applicable app markup. A budgeted key reserves the estimate until the session closes. Only actual usage is charged.",
    "",
    "Selecting `elevenlabs/scribe-v2-realtime`, `elevenlabs/scribe-v3-live`, or `google/gemini-3.5-transcribe-live` opens a transcription session automatically.",
    "",
    "With `google/gemini-3.5-transcribe-live`, append mono PCM16 audio (24 kHz by default, or configure 16 kHz before streaming) and commit each utterance. The default language is en-US. Set `session.audio.input.transcription.languages` before the first append for other languages. Read interim transcription deltas and use the completed transcript as authoritative. Wait for the completed or failed event before starting the next utterance. Disconnecting after audio reaches the provider finalizes the pending utterance and settles reported usage. Only manual turn detection is supported.",
    "",
    "With `google/gemini-3.8-live`, send text, base64 JPEG frames, or mono 24 kHz PCM16 audio. Responses stream audio and a transcript. Manual audio turns use `input_audio_buffer.commit` followed by `response.create`. Only manual turn detection is supported. Configure instructions and function tools with `session.update` before the first `response.create`. Later changes return a client error and the socket stays open. Send `response.cancel` to interrupt generation. Cancelling before input reaches Vertex incurs no charge for that turn. After dispatch, the response includes usage incurred through the interruption. A response that finished first reports completion. Output arriving after cancellation is suppressed, so the client may receive only part of a completed response. Continue on the same socket. A text or camera turn immediately following an interruption includes 20 ms of silence in the provider input.",
    "",
    "Events sent and received over both routes use the OpenAI Realtime protocol. See OpenAI's [Realtime conversations guide](https://developers.openai.com/api/docs/guides/realtime-conversations).",
    "",
    "```js",
    'import WebSocket from "ws";',
    "",
    "const ws = new WebSocket(",
    `    "wss://gen.pollinations.ai/v1/realtime?model=${DEFAULT_REALTIME_MODEL}",`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal JS snippet shown in docs
    "    { headers: { Authorization: `Bearer ${process.env.POLLINATIONS_API_KEY}` } },",
    ");",
    "",
    'ws.on("open", () => ws.send(JSON.stringify({',
    '    type: "session.update",',
    '    session: { type: "realtime", instructions: "Be concise." },',
    "})));",
    'ws.on("message", (m) => console.log(JSON.parse(m.toString())));',
    "```",
    "",
    "**Browser audio:** play the model's audio through an `<audio>` element (e.g. a Web Audio `MediaStreamDestination` set as the element's `srcObject`), not straight to the Web Audio output. The browser only uses audio-element output as the echo-cancellation reference, so without it the mic re-captures the model's voice and it starts replying to itself.",
    "",
    `**Realtime models:** ${realtimeModelDisplayNames}`,
].join("\n");
const EMBEDDINGS_DOCS = interpolate(EMBEDDINGS_MD.trim(), MODEL_VARS);
const OCR_DOCS = interpolate(OCR_MD.trim(), MODEL_VARS);

// Composition: the "api" section copy mirrors the Scalar API Reference page
// — intro + quick start + auth + all generation modalities + models + media
// storage + account + safety + errors. Wallets, CLI, and MCP are separate sections.
const GEN_API_DOCS = [
    INTRODUCTION_DOCS,
    QUICK_START_DOCS,
    AUTHENTICATION_DOCS,
    X402_PREPAID_KEYS_DOCS,
    TEXT_GENERATION_DOCS,
    IMAGE_GENERATION_DOCS,
    VIDEO_GENERATION_DOCS,
    REALTIME_DOCS,
    MODEL3D_GENERATION_DOCS,
    AUDIO_GENERATION_DOCS,
    ASYNC_JOBS_DOCS,
    EMBEDDINGS_DOCS,
    OCR_DOCS,
    MODELS_DOCS,
    MEDIA_STORAGE_DOCS,
    ACCOUNT_DOCS,
    SAFETY_DOCS,
    ERRORS_DOCS,
    PUBLIC_STATS_DOCS,
].join("\n\n");

const USER_WALLETS_SECTION = `## Pollinations Pay\n\n${USER_WALLETS_DOCS}`;
const PUBLISH_MODEL_SECTION = `## Publish a Model\n\n${PUBLISH_MODEL_DOCS}`;
const PUBLISH_AGENT_SECTION = `## Publish an Agent\n\n${PUBLISH_AGENT_DOCS}`;
const CLI_SECTION = `## CLI\n\n${CLI_DOCS}`;
const CODING_HARNESSES_SECTION = `## Coding Harnesses\n\n${CODING_HARNESSES_DOCS}`;
const MCP_SECTION = `## MCP Servers\n\n${MCP_DOCS}`;
const SANDBOXES_SECTION = `## Sandboxes\n\n${SANDBOXES_DOCS}\n\n### Sandboxes API\n\n${SANDBOXES_API_MD.trim()}`;
const SITES_SECTION = `## Sites\n\n${SITES_DOCS}`;

const LLM_DOC_TEXT = [
    GEN_API_DOCS,
    USER_WALLETS_SECTION,
    PUBLISH_MODEL_SECTION,
    PUBLISH_AGENT_SECTION,
    CLI_SECTION,
    CODING_HARNESSES_SECTION,
    MCP_SECTION,
    SANDBOXES_SECTION,
    SITES_SECTION,
].join("\n\n");

const LLM_DOC_SECTIONS: Record<string, string> = {
    api: GEN_API_DOCS,
    "pollinations-pay": USER_WALLETS_SECTION,
    byop: USER_WALLETS_SECTION,
    "publish-a-model": PUBLISH_MODEL_SECTION,
    "publish-an-agent": PUBLISH_AGENT_SECTION,
    cli: CLI_SECTION,
    "coding-harnesses": CODING_HARNESSES_SECTION,
    mcp: MCP_SECTION,
    "media-storage": MEDIA_STORAGE_DOCS,
    sandboxes: SANDBOXES_SECTION,
    sites: SITES_SECTION,
    x402: X402_PREPAID_KEYS_DOCS,
};

// llms-full.txt: a common companion to llms.txt (https://llmstxt.org) that
// inlines the docs so an agent gets them in one request instead of following
// the index. The llms.txt spec itself doesn't define it.
export const LLMS_FULL_TEXT = [
    "# Pollinations",
    "> Full Pollinations docs for agents in one file: the API guide, the polli CLI skill, and the CLI task recipes. Index: /llms.txt",
    LLM_DOC_TEXT,
    `## Polli CLI Skill\n\n${stripLeadingHeading(CLI_SKILL.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, ""))}`,
    `## Polli CLI Tasks\n\n${stripLeadingHeading(CLI_TASKS)}`,
].join("\n\n");

// Scalar's path routing gives every section its own URL, e.g.
// /docs/tag/pollinations-pay, in the same docs screen. Its slugs are the tag
// names lowercased with dashes.
const sectionSlug = (name: string) =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");

type DocsPage = {
    path: string;
    // The OpenAPI tag whose endpoints belong to this page; none on the home page.
    tag?: string;
    title: string;
    description: string;
    markdown: string;
    // Present once Scalar has rendered this page's own content.
    renderedSelector: string;
};

let docsPages: Map<string, DocsPage> | undefined;
let docsHomePage: DocsPage | undefined;

// Search titles for service sections whose tag name alone says little.
const SECTION_TITLES: Record<string, string> = {
    "MCP Servers": "Hosted MCP Servers",
    Sandboxes: "Cloud Linux Sandboxes for Coding Agents",
    "Publish an Agent": "Publish an AI Agent as an API",
    Sites: "Free Static Site Hosting",
    "Pollinations Pay": "Let Users Pay for AI in Your App",
    "Coding Harnesses": "Connect Claude Code, Codex and OpenCode",
};

// First sentence-sized paragraph of a guide, as plain text, for search snippets.
const summarize = (markdown: string): string => {
    const paragraph =
        markdown
            .split(/\n\s*\n/)
            .map((block) => block.trim())
            .find(
                (block) =>
                    /^[A-Za-z*`[]/.test(block) && !block.startsWith("```"),
            ) ?? "";
    const text = paragraph
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[`*_]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return text.length <= 160
        ? text
        : `${text.slice(0, 157).replace(/\s+\S*$/, "")}…`;
};

function getDocsPages(): { pages: Map<string, DocsPage>; home: DocsPage } {
    if (!docsPages || !docsHomePage) {
        const tags = (generationDocumentation().tags ?? []) as {
            name: string;
            description?: string;
        }[];
        docsPages = new Map(
            tags.map(({ name, description = "" }) => {
                const slug = sectionSlug(name);
                return [
                    slug,
                    {
                        path: `${SEO_PATH}/tag/${slug}`,
                        tag: name,
                        title: `${SECTION_TITLES[name] ?? name} – Pollinations API Docs`,
                        description: summarize(description) || SEO_DESCRIPTION,
                        markdown: `# ${name}\n\n${description}`,
                        renderedSelector: `[id="api/tag/${slug}"]`,
                    },
                ];
            }),
        );
        // The home page links every section so crawlers find their URLs.
        const sectionLinks = tags
            .map(
                ({ name }) =>
                    `- [${name}](${SEO_PATH}/tag/${sectionSlug(name)})`,
            )
            .join("\n");
        docsHomePage = {
            path: SEO_PATH,
            title: SEO_TITLE,
            description: SEO_DESCRIPTION,
            markdown: `# Pollinations API\n\n${INTRODUCTION_DOCS}\n\n## Sections\n\n${sectionLinks}`,
            renderedSelector: `a[href="${SEO_PATH}/tag/quick-start"]`,
        };
    }
    return { pages: docsPages, home: docsHomePage };
}

/** Every docs page's path, home first, for the sitemap. */
export function docsPagePaths(): string[] {
    const { pages, home } = getDocsPages();
    return [home.path, ...[...pages.values()].map((page) => page.path)];
}

type DocsOperation = {
    tags?: string[];
    summary?: string;
    description?: string;
    parameters?: { name?: string; description?: string }[];
};

// A section's endpoints as Markdown, so an API section's first response
// carries its reference text (summary, path, description, parameters) too.
function endpointsMarkdown(schema: OpenApiSchema, tag: string): string {
    const paths = (schema.paths ?? {}) as Record<
        string,
        Record<string, DocsOperation>
    >;
    return Object.entries(paths)
        .flatMap(([path, item]) =>
            Object.entries(item)
                .filter(([, operation]) => operation?.tags?.includes(tag))
                .map(([method, operation]) => {
                    const endpoint = `${method.toUpperCase()} ${path}`;
                    const parameters = (operation.parameters ?? [])
                        .filter((parameter) => parameter.name)
                        .map(
                            ({ name, description }) =>
                                `- \`${name}\`${description ? `: ${description}` : ""}`,
                        )
                        .join("\n");
                    return [
                        `## ${operation.summary ?? endpoint}`,
                        `\`${endpoint}\``,
                        operation.description,
                        parameters,
                    ]
                        .filter(Boolean)
                        .join("\n\n");
                }),
        )
        .join("\n\n");
}

// Operations under a tag (/docs/tag/image/GET/...) share their tag's page;
// tag groups and the introduction share the home page. An unknown tag has none.
function docsPageFor(path: string): DocsPage | undefined {
    const { pages, home } = getDocsPages();
    const slug = path.match(/^\/docs\/tag\/([^/]+)/)?.[1];
    return slug ? pages.get(slug) : home;
}

// The page's text as HTML in the first response, so crawlers read it without
// running Scalar. It sits beside Scalar's mount point (Scalar would hydrate,
// and keep, anything inside it) and stays until Scalar has rendered the same
// section, so a failed schema load still leaves it readable. Guides embed
// screenshots as <p><img></p> for GitHub: keep those as images while every
// other raw HTML tag stays escaped.
const fallbackHtmlCache = new Map<string, string>();
function docsFallbackHtml(page: DocsPage, endpoints: string): string {
    // Endpoints differ only when Enter was unavailable: don't keep that copy.
    const key = `${page.path} ${endpoints.length}`;
    let html = fallbackHtmlCache.get(key);
    if (html === undefined) {
        html = micromark(
            [page.markdown, endpoints]
                .filter(Boolean)
                .join("\n\n")
                .replace(
                    /<p align="left"><img src="([^"]+)" alt="([^"]+)"[^>]*><\/p>/g,
                    "![$2]($1)",
                ),
            { extensions: [gfm()], htmlExtensions: [gfmHtml()] },
        );
        fallbackHtmlCache.set(key, html);
    }
    return html;
}

// Scalar's styles load with its script, so the fallback carries its own
// docs-like look for the moment before Scalar renders (or if it fails).
const DOCS_TEXT_CSS =
    // Cover the screen while present: Scalar renders and scrolls underneath,
    // so a failed schema load can't scroll the readable text out of view.
    // Scalar's background and font, with the shared UI's text and link colours.
    "#docs-text{position:fixed;inset:0;z-index:5;overflow:auto;box-sizing:border-box;padding:48px max(24px,calc((100% - 780px) / 2));background:#09090b;color:var(--polli-color-text-strong);font:16px/1.65 Inter,ui-sans-serif,system-ui,sans-serif}" +
    "#docs-text a{color:var(--polli-color-text-soft)}#docs-text code,#docs-text pre{font:14px/1.5 ui-monospace,monospace}" +
    "#docs-text pre{overflow-x:auto;padding:12px;border-radius:8px;background:var(--polli-color-surface-block)}" +
    "#docs-text img{max-width:min(100%,560px);height:auto}#docs-text table{display:block;overflow-x:auto}" +
    // Desktop keeps Scalar's drawer (288px) visible beside the text.
    "@media (width >= 1000px){#docs-text{left:var(--refs-sidebar-width,288px)}}";

const removeFallbackOnceRendered = (selector: string) => `(function () {
  var text = document.getElementById('docs-text');
  var app = document.getElementById('app');
  if (!text || !app) return;
  function check() {
    if (!app.querySelector(${JSON.stringify(selector)})) return false;
    text.remove();
    return true;
  }
  if (check()) return;
  var observer = new MutationObserver(function () { if (check()) observer.disconnect(); });
  observer.observe(app, { childList: true, subtree: true });
})();`;

// Scalar switches sections with pushState and leaves the head alone, so
// keep the title, description and canonical in step with the URL's section.
let docsTitleScript: string | undefined;
function getDocsTitleScript(): string {
    if (docsTitleScript === undefined) {
        const { pages, home } = getDocsPages();
        const meta = ({ title, description, path }: DocsPage) => ({
            title,
            description,
            path,
        });
        const sections = Object.fromEntries(
            [...pages].map(([slug, page]) => [slug, meta(page)]),
        );
        docsTitleScript = `(function () {
  var sections = ${JSON.stringify(sections)};
  var home = ${JSON.stringify(meta(home))};
  function set(selector, attribute, value) {
    document.querySelectorAll(selector).forEach(function (el) { el.setAttribute(attribute, value); });
  }
  function sync() {
    var parts = location.pathname.split('/');
    var page = (parts[2] === 'tag' && sections[parts[3]]) || home;
    document.title = page.title;
    set('meta[name="description"],meta[property="og:description"],meta[name="twitter:description"]', 'content', page.description);
    set('meta[property="og:title"],meta[name="twitter:title"]', 'content', page.title);
    var url = location.origin + page.path;
    set('link[rel="canonical"]', 'href', url);
    set('meta[property="og:url"]', 'content', url);
  }
  ['pushState', 'replaceState'].forEach(function (name) {
    var original = history[name];
    history[name] = function () { var result = original.apply(this, arguments); sync(); return result; };
  });
  window.addEventListener('popstate', sync);
  sync();
})();`;
    }
    return docsTitleScript;
}

// Scalar tag anchors for the retired /docs/guides/:id pages.
const GUIDE_REDIRECT_TAGS: Record<string, string> = {
    byop: "pollinations-pay",
    models: "publish-a-model",
    "community-models": "publish-a-model",
    agents: "publish-an-agent",
    "community-agents": "publish-an-agent",
    cli: "cli",
    mcp: "mcp-servers",
};

function pollinationsDocsHtml(appKey: string): string {
    const navIcons = JSON.stringify(DOC_TAG_NAV_ICON_HTML);
    const sectionSlugs = JSON.stringify([...getDocsPages().pages.keys()]);
    const sidebarBrand = JSON.stringify(
        `<a href="/docs" class="ph-docs-brand" aria-label="Pollinations Docs"><span class="ph-docs-mark" aria-hidden="true">${BRAND_MARK_SVG}</span><span class="ph-docs-divider" aria-hidden="true"></span><span class="ph-docs-label">Docs</span></a>`,
    );
    const sidebarLinks = JSON.stringify(DOCS_SUPPORT_LINKS_HTML);
    const menuLinks = JSON.stringify(DOCS_MENU_LINKS)
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;");
    // Sign-in is the published <polli-connect> drop-in, pinned like Scalar.
    const connect = appKey
        ? `<div class="ph-docs-account"><polli-connect app-key="${appKey}" label="Connect account" budget="5" expiry="7" hide-buy-pollen menu-links="${menuLinks}"></polli-connect></div>`
        : "";
    return `<style>${POLLINATIONS_DOCS_CSS}</style>
<div class="ph-fab-cluster">
  <button class="ph-fab ph-fab-copy" type="button" aria-label="Copy full docs as Markdown" title="Copy the full docs as Markdown">
    <span class="ph-fab-face ph-fab-idle"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy for LLM</span>
    <span class="ph-fab-face ph-fab-done" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Copied</span>
  </button>
</div>
${connect}
<script>
(function () {
  // Sections used to live at /docs#tag/...; they now have their own paths.
  // Older links used renamed slugs or an emoji prefix (#tag/%EF%B8%8F-text,
  // #tag/-audio); a tag that no longer exists opens the docs home.
  var sections = ${sectionSlugs};
  var renamed = { byop: 'pollinations-pay', 'connect-user-wallets': 'pollinations-pay', mcp: 'mcp-servers' };
  function legacyHashPath() {
    var match = window.location.hash.match(/^#(tag|tag-group|description)\\/([^/]*)(.*)$/);
    if (!match) return null;
    var slug = match[2];
    try { slug = decodeURIComponent(slug); } catch (error) {}
    slug = slug.toLowerCase().replace(/^[^a-z0-9]+/, '');
    slug = renamed[slug] || slug;
    if (match[1] === 'tag' && sections.indexOf(slug) < 0) return '/docs' + window.location.search;
    return '/docs/' + match[1] + '/' + slug + match[3] + window.location.search;
  }
  // Load the section's own page, so its text is there if Scalar fails.
  var initialPath = legacyHashPath();
  if (initialPath) window.location.replace(initialPath);
  window.addEventListener('hashchange', function () {
    var path = legacyHashPath();
    if (path) window.location.replace(path);
  });

  // Copy for LLM — always copies the full doc (api + integrations).
  var copy = document.querySelector('.ph-fab-copy');
  if (copy) {
    copy.addEventListener('click', async function () {
      var res = await fetch('/docs/llm.txt');
      await navigator.clipboard.writeText(await res.text());
      copy.classList.add('is-copied');
      setTimeout(function () { copy.classList.remove('is-copied'); }, 1500);
    });
  }
  // Rebuild the reference whenever the connected key changes, so Scalar's
  // manually edited credentials are cleared on Disconnect too.
  var connect = document.querySelector('polli-connect');
  var account = document.querySelector('.ph-docs-account');
  var connectStarted = false;
  var docsKey = null;
  if (connect) {
    var authenticate = (${authenticateDocsRequest});
    // The button sends the current page as its sign-in redirect, and only
    // /docs is registered: sign in from /docs, then go back to the page the
    // reader started on. This script runs before the button's.
    var getStorage = function () { return window.sessionStorage; };
    var docsReturn = (${takeDocsReturn})(getStorage, window.location.search);
    if (docsReturn.returnNow) window.location.replace(docsReturn.returnNow);
    var returnPath = docsReturn.returnAfterSignIn;
    var saveReturn = (${saveDocsReturn});
    connect.addEventListener('click', function () {
      if (connect.apiKey || window.location.pathname === '${SEO_PATH}') return;
      // Without a saved page, stay put rather than strand the reader on /docs.
      if (!saveReturn(getStorage, window.location.pathname + window.location.search + window.location.hash)) return;
      history.replaceState(history.state, '', '${SEO_PATH}');
    }, true);
    connect.addEventListener('change', function () {
      var apiKey = connect.apiKey;
      if (apiKey && returnPath) {
        window.location.replace(returnPath);
        returnPath = null;
        return;
      }
      document.body.classList.toggle('ph-docs-connected', !!apiKey);
      // Moving the element into a rebuilt drawer rehydrates the same key.
      if (apiKey === docsKey) return;
      docsKey = apiKey;
      if (!window.pollinationsDocsReference) return;
      window.pollinationsDocsReference.destroy();
      window.pollinationsDocsReference = Scalar.createApiReference('#app', Object.assign({}, window.pollinationsDocsConfiguration, {
        authentication: {
          preferredSecurityScheme: 'bearerAuth',
          securitySchemes: { bearerAuth: { token: apiKey ? 'YOUR_API_KEY' : '' } },
        },
        // Pinned Scalar 1.74 calls this with the actual outbound Request.
        onRequestBuilt: function (event) { authenticate(event.request, apiKey); },
      }));
    });
  }
  // Text-based DOM scan for Scalar buttons whose class names get hashed
  // by the CDN bundle — we tag them by their stable label so our CSS can
  // hide ("Ask AI") or style ("Show more") them.
  var navIcons = ${navIcons};
  function normalizeScalarNavLabel(text) {
    return text.replace(/\\s+/g, ' ').trim().replace(/\\s*(Open|Close)\\s*Group$/i, '').trim();
  }
  // Scalar 1.74 folds the drawer's groups (Get Started, Guides, ...). Open
  // each once on load so every page is listed, as before; readers can still
  // fold them.
  var openedGroups = new WeakSet();
  function openDrawerGroups() {
    var groups = document.querySelectorAll('.scalar-app [data-sidebar-id^="api/tag-group/"]');
    for (var g = 0; g < groups.length; g++) {
      if (openedGroups.has(groups[g])) continue;
      var toggle = groups[g].firstElementChild && groups[g].firstElementChild.querySelector('button[aria-expanded="false"]');
      openedGroups.add(groups[g]);
      if (toggle) toggle.click();
    }
  }
  function scanScalarButtons() {
    openDrawerGroups();
    var sidebars = document.querySelectorAll('.scalar-app .t-doc__sidebar');
    for (var s = 0; s < sidebars.length; s++) {
      if (!sidebars[s].querySelector('.ph-docs-brand')) {
        sidebars[s].insertAdjacentHTML('afterbegin', ${sidebarBrand});
      }
      if (!sidebars[s].querySelector('.ph-docs-links')) {
        sidebars[s].insertAdjacentHTML('beforeend', ${sidebarLinks});
      }
    }
    var accountSidebar = Array.from(sidebars).find(function (sidebar) {
      return sidebar.getClientRects().length > 0;
    }) || sidebars[0];
    if (account && accountSidebar && account.parentElement !== accountSidebar) {
      accountSidebar.appendChild(account);
    }
    // Start the button only once it sits in the drawer. Moving a started
    // button restarts it, and a restart while it redeems a sign-in drops the key.
    if (account && account.parentElement === accountSidebar && !connectStarted) {
      connectStarted = true;
      var connectScript = document.createElement('script');
      connectScript.src = '${CONNECT_CDN}';
      connectScript.integrity = '${CONNECT_INTEGRITY}';
      connectScript.crossOrigin = 'anonymous';
      document.head.appendChild(connectScript);
    }
    var nodes = document.querySelectorAll('button, a, [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var text = (nodes[i].textContent || '').trim();
      var navText = normalizeScalarNavLabel(text);
      if (text === 'Open Menu' || text === 'Close Menu') nodes[i].setAttribute('aria-label', text);
      if (/^ask ai\\b/i.test(text)) nodes[i].style.display = 'none';
      else if (/^show more\\b/i.test(text)) nodes[i].classList.add('ph-show-more');
      else if (navIcons[navText] && !nodes[i].querySelector('.ph-doc-icon')) {
        nodes[i].classList.add('ph-doc-nav-item');
        var indent = nodes[i].querySelector('.scalar-sidebar-indent');
        if (indent) indent.insertAdjacentHTML('afterend', navIcons[navText]);
        else nodes[i].insertAdjacentHTML('afterbegin', navIcons[navText]);
      }
    }
  }
  scanScalarButtons();
  new MutationObserver(scanScalarButtons).observe(document.body, { childList: true, subtree: true });
})();
</script>`;
}

function withHtmlClass(html: string, className: string): string {
    return html.replace(/<html([^>]*)>/i, (match, attrs: string) => {
        const classMatch = attrs.match(/\sclass=(["'])(.*?)\1/i);
        if (!classMatch) return `<html${attrs} class="${className}">`;

        const classes = classMatch[2].split(/\s+/).filter(Boolean);
        if (classes.includes(className)) return match;

        return match.replace(
            classMatch[0],
            ` class=${classMatch[1]}${[...classes, className].join(" ")}${classMatch[1]}`,
        );
    });
}

function generationDocumentation(): OpenApiSchema {
    return {
        servers: [{ url: "https://gen.pollinations.ai" }],
        info: {
            title: "Pollinations API",
            version: "0.3.0",
            description: INTRODUCTION_DOCS,
        },
        components: {
            securitySchemes: {
                bearerAuth: {
                    type: "http",
                    scheme: "bearer",
                    bearerFormat: "Secret key",
                    description:
                        "Secret key from [enter.pollinations.ai](https://enter.pollinations.ai/keys)",
                },
            },
        },
        security: [{ bearerAuth: [] }],
        "x-tagGroups": [
            {
                name: "Get Started",
                tags: [DOC_TAGS.quickStart, DOC_TAGS.authentication],
            },
            {
                name: "Guides",
                tags: [
                    DOC_TAGS.userWallets,
                    DOC_TAGS.publishAgent,
                    DOC_TAGS.publishModel,
                    DOC_TAGS.sandboxes,
                    DOC_TAGS.sites,
                    DOC_TAGS.codingHarnesses,
                    DOC_TAGS.mcpServers,
                    DOC_TAGS.cli,
                ],
            },
            {
                name: "Generation",
                tags: [
                    DOC_TAGS.text,
                    DOC_TAGS.image,
                    DOC_TAGS.video,
                    DOC_TAGS.jobs,
                    DOC_TAGS.realtime,
                    DOC_TAGS.model3d,
                    DOC_TAGS.audio,
                    DOC_TAGS.embeddings,
                    DOC_TAGS.ocr,
                ],
            },
            {
                name: "Resources",
                tags: [
                    DOC_TAGS.models,
                    DOC_TAGS.communityModels,
                    DOC_TAGS.communityAgents,
                    DOC_TAGS.quests,
                    DOC_TAGS.mediaStorage,
                    DOC_TAGS.sandboxesApi,
                    DOC_TAGS.account,
                    DOC_TAGS.x402PrepaidKeys,
                    DOC_TAGS.safety,
                    DOC_TAGS.errors,
                    DOC_TAGS.publicStats,
                ],
            },
        ],
        tags: [
            {
                name: DOC_TAGS.quickStart,
                description: stripLeadingHeading(QUICK_START_DOCS),
            },
            {
                name: DOC_TAGS.authentication,
                description: stripLeadingHeading(AUTHENTICATION_DOCS),
            },
            {
                name: DOC_TAGS.x402PrepaidKeys,
                description: stripLeadingHeading(X402_PREPAID_KEYS_DOCS),
            },
            {
                name: DOC_TAGS.userWallets,
                description: USER_WALLETS_DOCS,
            },
            {
                name: DOC_TAGS.publishModel,
                description: PUBLISH_MODEL_DOCS,
            },
            {
                name: DOC_TAGS.communityModels,
                description:
                    "Register, test, update, and remove community models owned by the authenticated account.",
            },
            {
                name: DOC_TAGS.publishAgent,
                description: PUBLISH_AGENT_DOCS,
            },
            {
                name: DOC_TAGS.communityAgents,
                description:
                    "Create, inspect, update, and remove managed agents owned by the authenticated account.",
            },
            {
                name: DOC_TAGS.cli,
                description: CLI_DOCS,
            },
            {
                name: DOC_TAGS.codingHarnesses,
                description: CODING_HARNESSES_DOCS,
            },
            {
                name: DOC_TAGS.mcpServers,
                description: MCP_DOCS,
            },
            {
                name: DOC_TAGS.sandboxes,
                description: SANDBOXES_DOCS,
            },
            {
                name: DOC_TAGS.sandboxesApi,
                description: SANDBOXES_API_MD.trim(),
            },
            {
                name: DOC_TAGS.sites,
                description: SITES_DOCS,
            },
            {
                name: DOC_TAGS.errors,
                description: stripLeadingHeading(ERRORS_DOCS),
            },
            {
                name: DOC_TAGS.safety,
                description: stripLeadingHeading(SAFETY_DOCS),
            },
            {
                name: DOC_TAGS.text,
                description: stripLeadingHeading(TEXT_GENERATION_DOCS),
            },
            {
                name: DOC_TAGS.image,
                description: stripLeadingHeading(IMAGE_GENERATION_DOCS),
            },
            {
                name: DOC_TAGS.video,
                description: stripLeadingHeading(VIDEO_GENERATION_DOCS),
            },
            {
                name: DOC_TAGS.jobs,
                description: stripLeadingHeading(ASYNC_JOBS_DOCS),
            },
            {
                name: DOC_TAGS.realtime,
                description: stripLeadingHeading(REALTIME_DOCS),
            },
            {
                name: DOC_TAGS.model3d,
                description: stripLeadingHeading(MODEL3D_GENERATION_DOCS),
            },
            {
                name: DOC_TAGS.audio,
                description: stripLeadingHeading(AUDIO_GENERATION_DOCS),
            },
            {
                name: DOC_TAGS.embeddings,
                description: stripLeadingHeading(EMBEDDINGS_DOCS),
            },
            {
                name: DOC_TAGS.ocr,
                description: stripLeadingHeading(OCR_DOCS),
            },
            {
                name: DOC_TAGS.models,
                description: stripLeadingHeading(MODELS_DOCS),
            },
            {
                name: DOC_TAGS.quests,
                description: "Public quest catalog and available rewards.",
            },
            {
                name: DOC_TAGS.mediaStorage,
                description: stripLeadingHeading(MEDIA_STORAGE_DOCS),
            },
            {
                name: DOC_TAGS.account,
                description: stripLeadingHeading(ACCOUNT_DOCS),
            },
            {
                name: DOC_TAGS.publicStats,
                description: stripLeadingHeading(PUBLIC_STATS_DOCS),
            },
        ],
    };
}

let generationSchemaPromise: Promise<OpenApiSchema> | undefined;

function getGenerationSchema(genApp: Hono<Env>): Promise<OpenApiSchema> {
    generationSchemaPromise ??= generateSpecs(genApp, {
        documentation: generationDocumentation(),
    }).then((schema) => transformGenerationSchema(schema as OpenApiSchema));
    return generationSchemaPromise;
}

function normalizeDocTagName(tag: string): string {
    return LEGACY_DOC_TAGS[tag] ?? tag;
}

function normalizeOperationTags(paths: OpenApiSchema): void {
    for (const pathItem of Object.values(paths)) {
        if (!pathItem || typeof pathItem !== "object") continue;
        for (const operation of Object.values(pathItem as OpenApiSchema)) {
            if (!operation || typeof operation !== "object") continue;
            const record = operation as { tags?: unknown };
            if (!Array.isArray(record.tags)) continue;
            record.tags = record.tags.map((tag) =>
                typeof tag === "string" ? normalizeDocTagName(tag) : tag,
            );
        }
    }
}

function transformGenerationSchema(schema: OpenApiSchema): OpenApiSchema {
    const paths: OpenApiSchema = {};
    for (const [path, value] of Object.entries(asRecord(schema.paths))) {
        const publicPath = path.replace(/^\/api\/account(?=\/|$)/, "/account");
        paths[publicPath] = value;
    }
    normalizeOperationTags(paths);

    return {
        ...schema,
        paths,
    };
}

async function fetchEnterSchema(c: Context<Env>) {
    const url = new URL(c.req.url);
    url.pathname = "/api/docs/open-api/generate-schema";
    const response = await c.env.ENTER.fetch(
        new Request(url, {
            method: "GET",
            headers: c.req.raw.headers,
        }),
    );
    if (!response.ok) {
        throw new Error(`Enter OpenAPI schema returned ${response.status}`);
    }

    const schema = (await response.json()) as OpenApiSchema;
    return transformEnterSchema(stripGenerationPaths(schema));
}

async function fetchMediaSchema(
    c: Context<Env>,
): Promise<OpenApiSchema | undefined> {
    // Local dev merges the local media worker (port 8790, its wrangler [dev]
    // port) so schema changes are visible before a media prod deploy.
    const isolated = isIsolatedStaging(c.env);
    const mediaOrigin = isolated
        ? STAGING_WORKERS.media
        : c.env.ENVIRONMENT === "development"
          ? "http://localhost:8790"
          : "https://media.pollinations.ai";
    const url = `${mediaOrigin}/openapi.json`;
    // The isolated Media host only serves private image redirects.
    const response = isolated
        ? await c.env.MEDIA_SCHEMA?.fetch(url)
        : await fetch(url);
    if (!response?.ok) return undefined;
    const schema = (await response.json()) as OpenApiSchema;

    for (const [path, operations] of Object.entries(asRecord(schema.paths))) {
        if (!operations || typeof operations !== "object") continue;
        (operations as OpenApiSchema).servers = [{ url: mediaOrigin }];
        for (const [method, operation] of Object.entries(
            operations as OpenApiSchema,
        )) {
            if (!operation || typeof operation !== "object") continue;
            const record = operation as { tags?: unknown; security?: unknown };
            if (!Array.isArray(record.tags)) continue;
            record.tags = record.tags.map((tag) =>
                typeof tag === "string" ? normalizeDocTagName(tag) : tag,
            );
            // Public read routes do not require auth. Defensive override in
            // case the upstream media spec hasn't been redeployed with the
            // explicit `security: []` setting yet.
            if (isPublicMediaRead(method, path)) {
                record.security = [];
            }
        }
    }

    return schema;
}

function isPublicMediaRead(method: string, path: string): boolean {
    const lower = method.toLowerCase();
    if (lower !== "get" && lower !== "head") return false;
    return path === "/{id}" || path === "/{id}/metadata" || path === "/media";
}

// gen owns every docs tag. enter operations get their sidebar tag from their
// public path, so a tag string written in enter can never split a group.
function transformEnterSchema(schema: OpenApiSchema): OpenApiSchema {
    const paths: OpenApiSchema = {};
    for (const [path, value] of Object.entries(asRecord(schema.paths))) {
        if (!isPublicEnterPath(path)) continue;
        const publicPath = publicEnterPath(path);
        paths[publicPath] = isX402KeyPath(path)
            ? x402KeyPathItem(value)
            : withOperationTag(value, enterDocTag(publicPath));
    }
    return { ...schema, paths };
}

// x402 key purchases are served by enter itself and need no API key.
function x402KeyPathItem(pathItem: unknown): unknown {
    const tagged = asRecord(
        withOperationTag(pathItem, DOC_TAGS.x402PrepaidKeys),
    );
    for (const operation of Object.values(tagged)) {
        if (
            operation &&
            typeof operation === "object" &&
            !Array.isArray(operation)
        ) {
            (operation as OpenApiSchema).security = [];
        }
    }
    return { ...tagged, servers: [{ url: "https://enter.pollinations.ai" }] };
}

function enterDocTag(path: string): string {
    if (isPublicQuestCatalogPath(path)) return DOC_TAGS.quests;
    if (
        path === "/account/agents" ||
        path.startsWith("/account/agents/") ||
        path === "/account/my-models/endpoint-agents"
    ) {
        return DOC_TAGS.communityAgents;
    }
    if (
        path === "/account/my-models" ||
        path.startsWith("/account/my-models/")
    ) {
        return DOC_TAGS.communityModels;
    }
    return DOC_TAGS.account;
}

function withOperationTag(pathItem: unknown, tag: string): unknown {
    if (!pathItem || typeof pathItem !== "object") return pathItem;
    const tagged: OpenApiSchema = {};
    for (const [key, operation] of Object.entries(pathItem as OpenApiSchema)) {
        tagged[key] =
            operation &&
            typeof operation === "object" &&
            !Array.isArray(operation)
                ? { ...(operation as OpenApiSchema), tags: [tag] }
                : operation;
    }
    return tagged;
}

function stripGenerationPaths(schema: OpenApiSchema): OpenApiSchema {
    const paths: OpenApiSchema = {};
    for (const [path, value] of Object.entries(asRecord(schema.paths))) {
        if (!isGenerationPath(path)) {
            paths[path] = value;
        }
    }
    return { ...schema, paths };
}

function isGenerationPath(path: string): boolean {
    return (
        path === "/models" ||
        path === "/v1" ||
        path.startsWith("/v1/") ||
        path === "/image" ||
        path.startsWith("/image/") ||
        path === "/text" ||
        path.startsWith("/text/") ||
        path === "/audio" ||
        path.startsWith("/audio/") ||
        path === "/video" ||
        path.startsWith("/video/") ||
        path === "/generate" ||
        path.startsWith("/generate/")
    );
}

function injectSamples(schema: OpenApiSchema): OpenApiSchema {
    const paths = schema.paths as Record<string, unknown> | undefined;
    if (!paths) return schema;

    for (const [path, value] of Object.entries(paths)) {
        if (!value || typeof value !== "object") continue;
        const normalizedPath = path
            .replace(/:(\w+)\{[^}]*\}/g, "{$1}")
            .replace(/:(\w+)/g, "{$1}");
        for (const [method, operation] of Object.entries(
            value as Record<string, unknown>,
        )) {
            if (!operation || typeof operation !== "object") continue;
            const key = `${method} ${normalizedPath}`;
            const samples = CODE_SAMPLES[key];
            if (samples) {
                (operation as Record<string, unknown>)["x-codeSamples"] =
                    samples;
            }
            const example = RESPONSE_EXAMPLES[key];
            if (example) {
                const responses = (operation as Record<string, unknown>)
                    .responses as Record<string, unknown> | undefined;
                const ok = responses?.["200"] as
                    | Record<string, unknown>
                    | undefined;
                const content = ok?.content as
                    | Record<string, unknown>
                    | undefined;
                const json = content?.["application/json"] as
                    | Record<string, unknown>
                    | undefined;
                if (json) {
                    json.example = example;
                }
            }
        }
    }

    return schema;
}

function mergeSchemas(
    generationSchema: OpenApiSchema,
    enterSchema?: OpenApiSchema,
    mediaSchema?: OpenApiSchema,
): OpenApiSchema {
    const merged = {
        ...(enterSchema ?? {}),
        ...generationSchema,
        info: generationSchema.info,
        servers: generationSchema.servers,
        security: generationSchema.security,
        tags: generationSchema.tags,
        components: mergeComponents(
            asRecord(enterSchema?.components),
            asRecord(generationSchema.components),
        ),
        paths: {
            ...asRecord(enterSchema?.paths),
            ...asRecord(generationSchema.paths),
        },
    };

    if (!mediaSchema) return merged;

    return {
        ...merged,
        components: mergeComponents(
            asRecord(merged.components),
            asRecord(mediaSchema.components),
        ),
        paths: {
            ...asRecord(merged.paths),
            ...asRecord(mediaSchema.paths),
        },
    };
}

function mergeComponents(base: OpenApiSchema, overrides: OpenApiSchema) {
    const merged: OpenApiSchema = { ...base };
    for (const [key, value] of Object.entries(overrides)) {
        const baseValue = merged[key];
        if (
            baseValue &&
            value &&
            typeof baseValue === "object" &&
            typeof value === "object" &&
            !Array.isArray(baseValue) &&
            !Array.isArray(value)
        ) {
            merged[key] = { ...baseValue, ...value };
        } else {
            merged[key] = value;
        }
    }
    return merged;
}

function asRecord(value: unknown): OpenApiSchema {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value as OpenApiSchema;
}

function hasPublicOperations(schema?: OpenApiSchema): boolean {
    return Object.values(asRecord(schema?.paths)).some((pathItem) =>
        Object.entries(asRecord(pathItem)).some(
            ([method, operation]) =>
                /^(get|put|post|delete|patch|options|head|trace)$/.test(
                    method,
                ) &&
                operation !== null &&
                typeof operation === "object" &&
                !Array.isArray(operation),
        ),
    );
}

/**
 * Build the merged OpenAPI spec (generation + public account + media storage,
 * with code samples injected). Single source of truth for both the docs
 * Scalar route and the conventional /openapi.json alias.
 */
export async function buildMergedOpenApiSpec(
    c: Context<Env>,
    genApp: Hono<Env>,
): Promise<OpenApiSchema> {
    const [generationSchema, enterSchema, mediaSchema] = await Promise.all([
        getGenerationSchema(genApp),
        fetchEnterSchema(c),
        fetchMediaSchema(c).catch(() => undefined),
    ]);
    return {
        ...injectSamples(
            mergeSchemas(generationSchema, enterSchema, mediaSchema),
        ),
        // Agents that only read the schema (SDK generators, API directories)
        // never see llms.txt; externalDocs hands them the plain-text guide
        // with auth, the first call, and the error taxonomy.
        externalDocs: {
            description:
                "Agent guide: authentication, first call, errors and retries",
            url: `${getPublicOrigin(c)}/docs/llm.txt`,
        },
        // Keep contributor identity after merging so publication can reject a
        // partial reference without changing the live endpoint's availability.
        "x-schema-sources": {
            gen: hasPublicOperations(generationSchema),
            enter: hasPublicOperations(enterSchema),
            media: hasPublicOperations(mediaSchema),
        },
    };
}

const SCALAR_CDN =
    "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.74.0/dist/browser/standalone.js";
const SCALAR_INTEGRITY =
    "sha384-VXnKAz61Xwc3tbw1P+KKrUP7YbcsSl1Ik4is5UnogJyw9XEYZ5Ay/T1i0zPYtSZH";
const CONNECT_CDN =
    "https://cdn.jsdelivr.net/npm/@pollinations/ui@0.1.0-alpha.54/dist/connect.js";
const CONNECT_INTEGRITY =
    "sha384-Ev1Nx8uT/e/5L9upusMJ+20ATltDt8miXK2x+USvs8vrsXEft8DUJWY2bYB5QU7F";

export function createDocsRoutes(genApp: Hono<Env>): Hono<Env> {
    const docsPage: MiddlewareHandler<Env> = async (c, next) => {
        const publicUrl = getPublicUrl(c);
        if (publicUrl.hostname === "gen.myceli.ai") {
            publicUrl.hostname = "gen.pollinations.ai";
            return c.redirect(publicUrl.href, 302);
        }
        const found = docsPageFor(publicUrl.pathname);
        const page = found ?? getDocsPages().home;
        const status = found ? 200 : 404;
        c.header("Vary", "Accept", { append: true });
        if (acceptsMarkdown(c.req.header("accept") ?? "")) {
            // Cloudflare ignores Vary on cached responses: keep it private.
            c.header("Cache-Control", "private, max-age=3600");
            return c.body(LLM_DOC_TEXT, status, {
                "Content-Type": "text/markdown; charset=utf-8",
            });
        }
        // The same merged schema Scalar renders (Gen, Enter, Media). If Enter
        // is unavailable, Gen's own endpoints still fill the page.
        const endpoints = page.tag
            ? endpointsMarkdown(
                  await buildMergedOpenApiSpec(c, genApp).catch(() =>
                      getGenerationSchema(genApp),
                  ),
                  page.tag,
              )
            : "";
        const response = await Scalar<Env>({
            // Pin the CDN bundle so sidebar changes are verified before upgrading.
            cdn: SCALAR_CDN,
            pageTitle: page.title,
            title: page.title,
            favicon: FAVICON_DATA_URI,
            theme: "saturn",
            // Dark stays the default brand look, but readers can switch:
            // the reference styles itself from Scalar's theme variables,
            // so light mode needs no extra CSS.
            darkMode: true,
            hideDarkModeToggle: false,
            showDeveloperTools: "never",
            customCss: API_REFERENCE_CUSTOM_CSS,
            hideModels: true,
            hideClientButton: true,
            // One URL per section (/docs/tag/...) in the same screen.
            pathRouting: { basePath: SEO_PATH },
            persistAuth: false,
            telemetry: false,
            onSidebarClick: () => {
                // Let Scalar finish navigation before closing a guide's drawer.
                requestAnimationFrame(() => {
                    const close = document.querySelector<HTMLButtonElement>(
                        '.references-sidebar-mobile-open .t-doc__header button[aria-label="Close Menu"]',
                    );
                    close?.click();
                    close?.focus({ preventScroll: true });
                });
            },
            sources: [{ url: "/docs/open-api/generate-schema", title: "API" }],
            authentication: {
                preferredSecurityScheme: "bearerAuth",
                securitySchemes: {
                    bearerAuth: {
                        token: "",
                    },
                },
            },
        })(c, next);
        if (!response) return;
        // Expose the reference and its config so sign-in can rebuild it.
        const html = (await response.text())
            .replace(
                `<script src="${SCALAR_CDN}">`,
                `<script src="${SCALAR_CDN}" integrity="${SCALAR_INTEGRITY}" crossorigin="anonymous">`,
            )
            .replace(
                '<div id="app"></div>',
                `<style>${DOCS_TEXT_CSS}</style><div id="docs-text">${docsFallbackHtml(page, endpoints)}</div><div id="app"></div>`,
            )
            .replace(
                "</body>",
                `<script>${removeFallbackOnceRendered(page.renderedSelector)}${getDocsTitleScript()}</script></body>`,
            )
            .replace(
                "Scalar.createApiReference('#app',",
                "window.pollinationsDocsReference = Scalar.createApiReference('#app', window.pollinationsDocsConfiguration =",
            );
        const htmlWithMeta = withHtmlClass(
            injectDocsSocialHead(html, c, page),
            "dark",
        );
        const bodyOpenMatch = htmlWithMeta.match(/<body[^>]*>/);
        if (!bodyOpenMatch || bodyOpenMatch.index === undefined) {
            return c.html(htmlWithMeta, status);
        }
        const insertAt = bodyOpenMatch.index + bodyOpenMatch[0].length;
        return c.html(
            htmlWithMeta.slice(0, insertAt) +
                pollinationsDocsHtml(c.env.DOCS_APP_KEY ?? "") +
                htmlWithMeta.slice(insertAt),
            status,
        );
    };
    const routes = new Hono<Env>()
        .get("/", docsPage)
        .get("/tag/*", docsPage)
        .get("/tag-group/*", docsPage)
        .get("/description/*", docsPage)
        .get("/logo.svg", (c) => {
            c.header("Content-Type", "image/svg+xml");
            c.header("Cache-Control", "public, max-age=86400");
            return c.body(LOGO_WHITE_SVG);
        })
        .get("/llm.txt", (c) => {
            c.header("Cache-Control", "public, max-age=3600");
            const section = c.req.query("section");
            if (!section) return c.text(LLM_DOC_TEXT);
            const content = LLM_DOC_SECTIONS[section];
            if (!content) return c.text("Section not found", 404);
            return c.text(content);
        })
        .get("/polli-skill.md", (c) => c.text(CLI_SKILL))
        .get("/polli-tasks.md", (c) => c.text(CLI_TASKS))
        .get("/open-api/generate-schema", async (c) => {
            const merged = await buildMergedOpenApiSpec(c, genApp);
            if (c.req.query("format") === "yaml") {
                c.header("Content-Type", "application/yaml; charset=utf-8");
                return c.body(yamlStringify(merged));
            }
            return c.json(merged);
        });
    // The standalone guide pages moved into the Scalar reference as tag
    // sections; keep their old URLs redirecting so shared links survive.
    routes.get("/guides", (c) => c.redirect("/docs", 301));
    routes.get("/guides/:id", (c) => {
        const tag = GUIDE_REDIRECT_TAGS[c.req.param("id")];
        if (!tag) return c.text("Guide not found", 404);
        return c.redirect(`/docs/tag/${tag}`, 301);
    });
    return routes;
}
