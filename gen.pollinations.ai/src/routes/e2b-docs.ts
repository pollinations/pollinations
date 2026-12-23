import { describeRoute } from "hono-openapi";

// Lists the sandbox routes gen serves in the API reference. Fields, defaults
// and response bodies are E2B's: each entry links E2B's page for them instead
// of copying them, so only what Pollinations changes is written here.
const E2B_PAGES = "https://docs.e2b.dev/api-reference/sandboxes/";

const id = {
    name: "id",
    in: "path" as const,
    required: true,
    schema: { type: "string" as const, example: "example-sandbox" },
    description: "Sandbox ID, from create or list.",
};

type Entry = {
    e2bPage: string;
    e2bTitle: string;
    notes?: string;
    deprecated?: boolean;
    byId?: boolean;
    // Prepays runtime from the caller's credits.
    charges?: boolean;
    // Starts or resumes a sandbox, so the running limit applies.
    starts?: boolean;
    example?: unknown;
    created?: boolean;
};

function entry(
    summary: string,
    {
        e2bPage,
        e2bTitle,
        notes,
        deprecated,
        byId,
        charges,
        starts,
        example,
        created,
    }: Entry,
) {
    return describeRoute({
        tags: ["Sandboxes API"],
        summary,
        description: [
            notes,
            `Request and response fields: [E2B · ${e2bTitle}](${E2B_PAGES}${e2bPage})`,
        ]
            .filter(Boolean)
            .join("\n\n"),
        security: [{ bearerAuth: [] }],
        ...(deprecated && { deprecated }),
        ...(byId && { parameters: [id] }),
        ...(example !== undefined && {
            requestBody: {
                description: "Fields are on E2B's page, linked above.",
                content: {
                    "application/json": { schema: { example } },
                },
            },
        }),
        responses: {
            [created ? "201" : "2XX"]: {
                description: "Success. The body is described on E2B's page.",
            },
            401: { description: "Missing or invalid Pollinations API key." },
            ...(charges && {
                402: {
                    description:
                        "The key budget or available balance cannot cover the lease. Pollinations billing errors include a reason and a fixUrl.",
                },
            }),
            403: {
                description: "The key lacks the `account:machines` permission.",
            },
            ...(byId && {
                404: {
                    description: "No sandbox with this ID in your account.",
                },
            }),
            ...(starts && {
                429: {
                    description:
                        "The account has reached its running sandbox limit, or requests arrived too quickly. Retry after the delay when Retry-After is present.",
                },
            }),
        },
    });
}

// Not E2B's: the opt-in idle pause of a keep.
const IDLE =
    "With such a timeout, `idleTimeout` (seconds, at least 300) pauses a sandbox after that long without activity and keeps it for the next connect or request to a shared port to resume. Azure uses its native idle policy. For E2B, activity is checked every 5 minutes and includes a request to a shared port, a connect, an API request with the sandbox's own key, a successful authenticated SDK operation, or CPU use of 5% or more. Health probes and failed SDK operations do not count as activity. Left out, the current setting stays; 0 turns it off.";
const CREATE = `Pollinations turns auto-pause on by default, enforces secured access and prepays the first lease from your credits. A timeout over 600 seconds keeps the sandbox running until then, prepaid 10 minutes at a time. ${IDLE} With \`autoResume\` enabled (E2B SDK: \`lifecycle: { onTimeout: 'pause', autoResume: true }\`), any request to a port of the paused sandbox, including SDK operations, resumes it for 300 seconds, prepaid by the key that created it. Requests don't extend a running sandbox's lease or count as activity, and a longer create timeout does not carry over; a sandbox kept by a timeout over 600 seconds stays kept and pauses again when idle. A request whose body can't be sent again (over 1 MB, or streamed) gets a 502 while the sandbox resumes. It needs auto-pause with memory and an E2B template, otherwise 400. An \`iam\` configuration or non-empty \`volumeMounts\` return 400. Pollinations templates come logged in to polli with a key of their own; when your key has a budget, that key starts with a $0 budget and the response's \`notice\` links the page to give it a budget. That key can manage your sites, but not your agents and models unless you send \`publish: true\`, which your own key needs \`account:publish\` and \`account:keys\` for, otherwise 403.`;
const CONNECT = `Resumes a paused sandbox. Only \`timeout\` and \`idleTimeout\` are used, \`timeout\` 300 seconds if omitted. You prepay only the time beyond the current lease, and a timeout over 600 seconds keeps the sandbox running until then. ${IDLE} With a timeout of 600 seconds or less, \`idleTimeout: 0\` ends scheduled renewals when resuming a paused sandbox. On a running sandbox it only turns off idle suspension.`;

const port = {
    name: "port",
    in: "path" as const,
    required: true,
    schema: { type: "integer" as const, example: 8080 },
    description: "Port the sandbox serves, 1 to 65535.",
};

export const sandboxDocs = {
    create: entry("Create sandbox", {
        e2bPage: "create-sandbox-v2",
        e2bTitle: "Create sandbox (v2)",
        notes: CREATE,
        charges: true,
        starts: true,
        created: true,
        example: { templateID: "pollinations", timeout: 600 },
    }),
    createV1: entry("Create sandbox (v1)", {
        e2bPage: "create-sandbox",
        e2bTitle: "Create sandbox",
        notes: `Kept for E2B's CLI; prefer v2. ${CREATE}`,
        deprecated: true,
        charges: true,
        starts: true,
        created: true,
        example: { templateID: "pollinations", timeout: 600 },
    }),
    list: entry("List sandboxes", {
        e2bPage: "list-sandboxes-v2",
        e2bTitle: "List sandboxes (v2)",
        notes: "Lists only your sandboxes, whatever metadata filter you pass. Only the v2 path is available.",
    }),
    get: entry("Get sandbox", {
        e2bPage: "get-sandbox",
        e2bTitle: "Get sandbox",
        byId: true,
    }),
    connect: entry("Connect or resume sandbox", {
        e2bPage: "connect-sandbox-v2",
        e2bTitle: "Connect sandbox (v2)",
        notes: CONNECT,
        byId: true,
        charges: true,
        starts: true,
        example: { timeout: 600 },
    }),
    connectV1: entry("Connect or resume sandbox (v1)", {
        e2bPage: "connect-to-sandbox",
        e2bTitle: "Connect to sandbox",
        notes: `Kept for E2B's CLI; prefer v2. ${CONNECT}`,
        deprecated: true,
        byId: true,
        charges: true,
        starts: true,
        example: { timeout: 600 },
    }),
    timeout: entry("Set sandbox timeout", {
        e2bPage: "set-sandbox-timeout",
        e2bTitle: "Set sandbox timeout",
        notes: `Extra runtime is prepaid from your credits; a shorter timeout refunds nothing. Over 600 seconds keeps the sandbox running until then; 600 or less ends that. ${IDLE}`,
        byId: true,
        charges: true,
        example: { timeout: 3600 },
    }),
    pause: entry("Pause sandbox", {
        e2bPage: "pause-sandbox",
        e2bTitle: "Pause sandbox",
        notes: "Stops the renewal a timeout over 600 seconds started. Unused prepaid time is not refunded.",
        byId: true,
    }),
    delete: entry("Delete sandbox", {
        e2bPage: "delete-sandbox",
        e2bTitle: "Delete sandbox",
        notes: "Unused prepaid time is not refunded. If the sandbox got a dedicated API key, revoke it separately.",
        byId: true,
    }),
    metrics: entry("Get sandbox metrics", {
        e2bPage: "get-sandbox-metrics",
        e2bTitle: "Get sandbox metrics",
        byId: true,
    }),
    logs: entry("Get sandbox logs", {
        e2bPage: "get-sandbox-logs",
        e2bTitle: "Get sandbox logs",
        notes: "Only this v1 path is available, not `/v2/sandboxes/{id}/logs`.",
        byId: true,
    }),
    network: entry("Update sandbox network", {
        e2bPage: "update-sandbox-network",
        e2bTitle: "Update sandbox network",
        byId: true,
        // Blocks all outbound traffic except the Pollinations API.
        example: { denyOut: ["0.0.0.0/0"], allowOut: ["gen.pollinations.ai"] },
    }),
    sharePort: describeRoute({
        tags: ["Sandboxes API"],
        summary: "Share sandbox port",
        description:
            "Not part of E2B's API. Makes the port at `https://{port}-{id}.pollinations.app`, returned as `url`, take only requests that carry `secret` (16 to 256 visible ASCII characters) in the `header` you name, `X-Pollinations-Secret` if you don't; others get 403. Sharing again replaces the secret. A request there resumes a paused sandbox first and extends a lease that ends within a minute, both prepaid like a connect by the key that shared the port. For a Telegram webhook, pass the webhook's `secret_token` with `X-Telegram-Bot-Api-Secret-Token`. Port 49983 and Azure SSH port 8022 cannot be shared. Azure reserves the Authorization header for ingress authentication. On Azure, pass `discordPublicKey` instead of a secret to accept signed Discord interactions. Verification pings are answered without a wake. Slash commands are acknowledged immediately and the original JSON is delivered by POST to the root of your sandbox port after the normal paid wake. The sandbox edits the deferred Discord response.",
        security: [{ bearerAuth: [] }],
        parameters: [id, port],
        requestBody: {
            content: {
                "application/json": {
                    schema: {
                        example: {
                            secret: "a-long-random-string",
                            header: "X-Telegram-Bot-Api-Secret-Token",
                        },
                    },
                },
            },
        },
        responses: {
            200: { description: "`url`: where the port is served." },
            400: {
                description:
                    "Invalid port, secret or header, port 49983, or Azure SSH port 8022.",
            },
            401: { description: "Missing or invalid Pollinations API key." },
            403: {
                description: "The key lacks the `account:machines` permission.",
            },
            404: { description: "No sandbox with this ID in your account." },
            409: {
                description:
                    "The Azure sandbox is paused or the port is already configured separately.",
            },
        },
    }),
    unsharePort: describeRoute({
        tags: ["Sandboxes API"],
        summary: "Unshare sandbox port",
        description: "Not part of E2B's API. Stops serving a shared port.",
        security: [{ bearerAuth: [] }],
        parameters: [id, port],
        responses: {
            204: { description: "The port is no longer served." },
            401: { description: "Missing or invalid Pollinations API key." },
            404: { description: "No sandbox with this ID in your account." },
        },
    }),
    pricing: describeRoute({
        tags: ["Sandboxes API"],
        summary: "Get sandbox pricing",
        description:
            "Pollinations' rates in credits per vCPU-second and per GiB-second of memory, each Pollinations template's name, provider (`e2b` or `azure`), size, disk and rates, and how many sandboxes an account can run at once. The top-level rates apply to other E2B templates. No key needed.",
        security: [],
        responses: {
            200: {
                description: "Rates, template sizes and the running limit.",
            },
        },
    }),
};
