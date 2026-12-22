import type { ConsentPermission } from "@shared/auth/authorize-config.ts";

export interface ApiKey {
    id: string;
    name?: string | null;
    start?: string | null;
    createdAt: string;
    lastRequest?: string | null;
    expiresAt?: string | null;
    enabled?: boolean;
    permissions: { models?: string[]; account?: ConsentPermission[] } | null;
    metadata: Record<string, unknown> | null;
    pollenBalance?: number | null;
    questPollenOnly?: boolean;
    byopClientKeyId?: string | null;
}

export interface ApiKeyUpdateParams {
    name?: string;
    allowedModels?: string[] | null;
    pollenBudget?: number | null;
    accountPermissions?: ConsentPermission[] | null;
    questPollenOnly?: boolean;
    expiresAt?: Date | null;
    redirectUris?: string[];
    earningsEnabled?: boolean;
}

export interface ApiKeyManagerProps {
    /** Undefined while loading. */
    apiKeys: ApiKey[] | undefined;
    onCreate: (formData: CreateApiKey) => Promise<CreateApiKeyResponse>;
    onUpdate: (id: string, updates: ApiKeyUpdateParams) => Promise<void>;
    onDelete: (id: string) => Promise<void>;
    /** Gives a secret key a new value and returns it. */
    onRotate: (id: string) => Promise<string>;
    /** Reload the keys; editing starts from the server's current values. */
    onRefresh?: () => Promise<ApiKey[] | null | undefined>;
}

export type CreateApiKey = {
    name: string;
    description?: string;
    keyType?: "publishable" | "secret";
    /** Model IDs this key can access. null = all models allowed */
    allowedModels?: string[] | null;
    /** Budget cap in USD for this key. null = unlimited */
    pollenBudget?: number | null;
    /** Days until expiry. null = no expiry */
    expiryDays?: number | null;
    /** Account permissions: ["profile", "usage", "keys", "machines", "publish"]. null = no permissions */
    accountPermissions?: ConsentPermission[] | null;
    /** Never spend paid balance; requests stop when Quest balance runs out */
    questPollenOnly?: boolean;
    /** Allowed OAuth redirect URLs for publishable keys (RFC 8252 port-agnostic loopback) */
    redirectUris?: string[];
    /** Enable BYOP app earnings for publishable app keys */
    earningsEnabled?: boolean;
};

export type CreateApiKeyResponse = ApiKey & {
    key: string;
};
