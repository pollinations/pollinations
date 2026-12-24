import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import * as schema from "../db/better-auth.ts";
import {
    EXCLUDE_AGENTS_PERMISSION,
    toModelPermissions,
} from "../registry/model-permissions.ts";
import { findClientKey } from "./api-key.ts";
import { redirectUrisOf } from "./api-key-metadata.ts";
import { sanitizeAuthorizeAccountPermissions } from "./authorize-config.ts";
import {
    isAllowedRedirectUrl,
    redirectUriMatchesAllowlist,
} from "./redirect-uri.ts";

export type ApiKeyType = "secret" | "publishable";

export type CallerMetadata = {
    redirectUris?: string[];
    redirectUri?: string;
    redirectOrigin?: string;
    deviceUserCode?: string;
    requestedClientId?: string;
    description?: string;
    earningsEnabled?: boolean;
};

type CreateApiKeyForUserInput = {
    authClient: CreateApiKeyAuthClient;
    dbBinding: D1Database;
    userId: string;
    name: string;
    type: ApiKeyType;
    expiresIn?: number;
    /** A fixed deadline, stored as given. Overrides `expiresIn`. */
    expiresAt?: Date | null;
    allowedModels?: string[] | null;
    excludeAgents?: boolean;
    pollenBudget?: number | null;
    questPollenOnly?: boolean;
    accountPermissions?: string[] | null;
    metadata?: CallerMetadata;
    defaultCreatedVia: string;
    createdByApiKeyId?: string;
    originAppKeyId?: string;
    /** The app of the sign-in key creating this key, which it keeps. */
    signInApp?: string;
};

type CreateApiKeyAuthClient = {
    api: {
        createApiKey: (args: {
            body: {
                name: string;
                prefix: string;
                userId: string;
                expiresIn?: number;
                metadata?: Record<string, unknown>;
                permissions?: Record<string, string[]>;
            };
        }) => Promise<{
            id?: string;
            key?: string;
            name?: string | null;
            start?: string | null;
            expiresAt?: Date | null;
        }>;
    };
};

type VerifiedClientAttribution = {
    clientId: string;
};

export function validateRedirectUriFormat(redirectUri: string): void {
    if (!/^[a-z][a-z0-9+\-.]*:\/\/.+/.test(redirectUri)) {
        throw new HTTPException(400, {
            message: "Must be a valid URL with a scheme (e.g. https://...)",
        });
    }
    let parsed: URL;
    try {
        parsed = new URL(redirectUri);
    } catch {
        throw new HTTPException(400, {
            message: "Must be a valid URL with a scheme (e.g. https://...)",
        });
    }
    if (parsed.hash) {
        throw new HTTPException(400, {
            message: "Redirect URI must not include a fragment",
        });
    }
    // Catches two URLs run together, e.g. typed after a pre-filled default.
    if (parsed.pathname.includes("://")) {
        throw new HTTPException(400, {
            message: "Redirect URI must be a single URL",
        });
    }
    if (!isAllowedRedirectUrl(parsed)) {
        throw new HTTPException(400, {
            message:
                "Redirect URI must use https://, except http:// is allowed for loopback hosts",
        });
    }
}

function cleanRedirectUris(redirectUris: string[]): string[] {
    return redirectUris
        .map((uri) => uri.trim())
        .filter((uri): uri is string => uri.length > 0);
}

function rejectInvalidClientId(): never {
    throw new HTTPException(400, {
        message: "Invalid client_id",
    });
}

// Caller-provided metadata is restricted to a typed allowlist. Server-controlled
// fields like keyType / createdVia / plaintextKey / app attribution can never
// be set or overridden by callers, even via /account/keys metadata patches.
function pickCallerMetadata(
    metadata: CallerMetadata | undefined,
    isPublishable: boolean,
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const redirectUris = cleanRedirectUris(metadata?.redirectUris ?? []);
    if (isPublishable && redirectUris.length > 0) {
        out.redirectUris = redirectUris;
    }
    if (typeof metadata?.redirectOrigin === "string")
        out.redirectOrigin = metadata.redirectOrigin;
    if (typeof metadata?.deviceUserCode === "string")
        out.deviceUserCode = metadata.deviceUserCode;
    if (typeof metadata?.description === "string")
        out.description = metadata.description;
    if (isPublishable) {
        out.earningsEnabled = metadata?.earningsEnabled === true;
    }
    return out;
}

type ApiKeyDb = ReturnType<typeof drizzle<typeof schema>>;

async function validateClientRedirectBinding(
    dbBinding: D1Database,
    db: ApiKeyDb,
    metadata: CallerMetadata | undefined,
): Promise<VerifiedClientAttribution | null> {
    if (!metadata) return null;
    const requestedClientId = metadata.requestedClientId;
    if (typeof requestedClientId !== "string") {
        return null;
    }

    const client = await findClientKey({ DB: dbBinding }, requestedClientId);
    if (!client) rejectInvalidClientId();
    const attribution = {
        clientId: client.key.id,
    };

    if (typeof metadata.deviceUserCode === "string") {
        const device = await db.query.deviceCode.findFirst({
            where: eq(
                schema.deviceCode.userCode,
                metadata.deviceUserCode.toUpperCase(),
            ),
        });
        if (
            !device ||
            device.status !== "pending" ||
            device.expiresAt < new Date() ||
            device.clientId !== requestedClientId
        ) {
            throw new HTTPException(400, {
                message: "client_id mismatch",
            });
        }
        return attribution;
    }

    if (typeof metadata.redirectUri !== "string") {
        throw new HTTPException(400, {
            message: "redirect_uri is required when client_id is provided",
        });
    }
    // No scheme/format check on the incoming redirect_uri here: scheme policy is
    // enforced at registration (validateRedirectUriFormat on the app key's
    // redirectUris). The allowlist match below is the only gate the auth flow
    // applies, so a registered URI of any kind round-trips unchanged.
    const allowlist = redirectUrisOf(client.key);
    if (!redirectUriMatchesAllowlist(metadata.redirectUri, allowlist)) {
        throw new HTTPException(400, {
            message: "redirect_uri not in allowlist for this client_id",
        });
    }
    return attribution;
}

export async function createApiKeyForUser({
    authClient,
    dbBinding,
    userId,
    name,
    type,
    expiresIn: requestedExpiresIn,
    expiresAt: requestedExpiresAt,
    allowedModels,
    excludeAgents,
    pollenBudget,
    questPollenOnly = false,
    accountPermissions,
    metadata,
    defaultCreatedVia,
    createdByApiKeyId,
    originAppKeyId,
    signInApp,
}: CreateApiKeyForUserInput) {
    const db = drizzle(dbBinding, { schema });
    const attribution = await validateClientRedirectBinding(
        dbBinding,
        db,
        metadata,
    );

    const isPublishable = type === "publishable";
    if (isPublishable && pollenBudget != null && pollenBudget !== 0) {
        throw new HTTPException(400, {
            message: "Publishable keys must have a budget of 0",
        });
    }
    const effectivePollenBudget = isPublishable ? 0 : pollenBudget;
    const callerMetadata = pickCallerMetadata(metadata, isPublishable);
    if (Array.isArray(callerMetadata.redirectUris)) {
        for (const uri of callerMetadata.redirectUris as string[]) {
            validateRedirectUriFormat(uri);
        }
    }

    const safeAccountPerms =
        sanitizeAuthorizeAccountPermissions(accountPermissions);

    // An App Key (pk_) never authenticates requests, so it holds no scopes.
    const permissions: Record<string, string[]> = {};
    if (!isPublishable) {
        if (allowedModels) {
            permissions.models = await toModelPermissions(
                dbBinding,
                allowedModels,
                userId,
            );
        }
        if (safeAccountPerms?.length) permissions.account = safeAccountPerms;
        if (excludeAgents) permissions[EXCLUDE_AGENTS_PERMISSION] = ["true"];
    }
    const hasPermissions = Object.keys(permissions).length > 0;
    const byopClientKeyId = !isPublishable
        ? (attribution?.clientId ?? null)
        : null;

    const prefix = isPublishable ? "pk" : "sk";
    // Better Auth counts a lifetime from its own clock, so a fixed deadline
    // is written back below as checked, in the whole seconds D1 stores.
    const expiresAt =
        requestedExpiresAt &&
        new Date(Math.floor(requestedExpiresAt.getTime() / 1000) * 1000);
    const expiresIn = expiresAt
        ? Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000))
        : requestedExpiresIn;
    const baseMetadata = {
        ...callerMetadata,
        keyType: type,
        createdVia: defaultCreatedVia,
        ...(createdByApiKeyId && { createdByApiKeyId }),
        ...(originAppKeyId && { originAppKeyId }),
        ...(signInApp && { signInApp }),
    };

    const created = await authClient.api.createApiKey({
        body: {
            name,
            prefix,
            userId,
            ...(expiresIn != null && { expiresIn }),
            metadata: baseMetadata,
            permissions: hasPermissions ? permissions : undefined,
        },
    });

    if (!created?.id || !created?.key) {
        throw new HTTPException(500, {
            message: "Failed to create API key",
        });
    }

    const finalMetadata = {
        ...baseMetadata,
        ...(isPublishable && { plaintextKey: created.key }),
    };

    const d1Updates: Partial<typeof schema.apikey.$inferInsert> = {
        metadata: JSON.stringify(finalMetadata),
    };
    if (effectivePollenBudget != null) {
        d1Updates.pollenBalance = effectivePollenBudget;
    }
    if (expiresAt) d1Updates.expiresAt = expiresAt;
    if (questPollenOnly) d1Updates.questPollenOnly = true;
    if (byopClientKeyId) d1Updates.byopClientKeyId = byopClientKeyId;

    await db
        .update(schema.apikey)
        .set(d1Updates)
        .where(eq(schema.apikey.id, created.id));

    const publicPermissions = Object.fromEntries(
        Object.entries(permissions).filter(
            ([name]) => name !== EXCLUDE_AGENTS_PERMISSION,
        ),
    );
    return {
        id: created.id,
        key: created.key,
        name: created.name,
        type,
        prefix,
        start: created.start,
        expiresAt: expiresAt ?? created.expiresAt,
        expiresIn,
        permissions: hasPermissions ? publicPermissions : null,
        excludeAgents: excludeAgents === true,
        pollenBudget: effectivePollenBudget ?? null,
        questPollenOnly,
        byopClientKeyId,
        metadata: finalMetadata,
    };
}
