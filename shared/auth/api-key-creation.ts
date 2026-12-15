import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { HTTPException } from "hono/http-exception";
import * as schema from "../db/better-auth.ts";
import { toModelPermissions } from "../registry/model-permissions.ts";
import { getRedirectUris, parseMetadata } from "./api-key-metadata.ts";
import { sanitizeAuthorizeAccountPermissions } from "./authorize-config.ts";
import { isUserBanned } from "./ban.ts";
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
        verifyApiKey: (args: { body: { key: string } }) => Promise<{
            valid: boolean;
            key?: { id?: string | null } | null;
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

/**
 * Resolve a publishable app key that may act as an OAuth client_id. Rejects
 * keys that are unknown, revoked, not publishable, or owned by a banned user.
 */
export async function findPublishableClientKey(
    authClient: CreateApiKeyAuthClient,
    db: ApiKeyDb,
    clientId: string,
): Promise<typeof schema.apikey.$inferSelect | null> {
    if (!clientId.startsWith("pk_")) return null;

    const result = await authClient.api.verifyApiKey({
        body: { key: clientId },
    });
    const keyId = result.valid ? result.key?.id : null;
    if (!keyId) return null;

    const clientKey = await db.query.apikey.findFirst({
        where: eq(schema.apikey.id, keyId),
    });
    if (!clientKey || clientKey.prefix !== "pk") return null;
    const owner = await db.query.user.findFirst({
        where: eq(schema.user.id, clientKey.referenceId),
    });
    if (!owner || isUserBanned(owner)) return null;
    return clientKey;
}

async function validateClientRedirectBinding(
    authClient: CreateApiKeyAuthClient,
    db: ApiKeyDb,
    metadata: CallerMetadata | undefined,
): Promise<VerifiedClientAttribution | null> {
    if (!metadata) return null;
    const requestedClientId = metadata.requestedClientId;
    if (typeof requestedClientId !== "string") {
        return null;
    }

    const clientKey = await findPublishableClientKey(
        authClient,
        db,
        requestedClientId,
    );
    if (!clientKey) rejectInvalidClientId();
    const attribution = {
        clientId: clientKey.id,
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
    const allowlist = getRedirectUris(parseMetadata(clientKey.metadata));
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
        authClient,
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
    if (allowedModels && !isPublishable) {
        permissions.models = await toModelPermissions(
            dbBinding,
            allowedModels,
            userId,
        );
    }
    if (safeAccountPerms && safeAccountPerms.length > 0 && !isPublishable) {
        permissions.account = safeAccountPerms;
    }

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
            permissions:
                Object.keys(permissions).length > 0 ? permissions : undefined,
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
    if (!isPublishable && attribution) {
        d1Updates.byopClientKeyId = attribution.clientId;
    }

    await db
        .update(schema.apikey)
        .set(d1Updates)
        .where(eq(schema.apikey.id, created.id));

    return {
        id: created.id,
        key: created.key,
        name: created.name,
        type,
        prefix,
        start: created.start,
        expiresAt: expiresAt ?? created.expiresAt,
        expiresIn,
        permissions: Object.keys(permissions).length > 0 ? permissions : null,
        pollenBudget: effectivePollenBudget ?? null,
        questPollenOnly,
        byopClientKeyId:
            !isPublishable && attribution ? attribution.clientId : null,
        metadata: finalMetadata,
    };
}
