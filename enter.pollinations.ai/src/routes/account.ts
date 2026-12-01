import type { Logger } from "@logtape/logtape";
import {
    hasAccountPermission,
    requireAccountPermission,
} from "@shared/auth/account-permissions.ts";
import { verifyGrantAgent } from "@shared/auth/agent-run-token.ts";
import type { AuthenticatedApiKey } from "@shared/auth/api-key.ts";
import {
    type ApiKeyType,
    createApiKeyForUser,
    validateRedirectUriFormat,
} from "@shared/auth/api-key-creation.ts";
import { apiKeyExpiresInSchema } from "@shared/auth/api-key-expires-in.ts";
import { parseMetadata } from "@shared/auth/api-key-metadata.ts";
import {
    CONSENT_PERMISSIONS,
    sanitizeAuthorizeAccountPermissions,
} from "@shared/auth/authorize-config.ts";
import { getAvailableBalance } from "@shared/billing/balance.ts";
import {
    atomicAdjustApiKeyBalance,
    atomicReserveApiKeyBalance,
} from "@shared/billing/deduction.ts";
import { getFundedUserBalance } from "@shared/billing/internal-automation.ts";
import { claimReward } from "@shared/billing/rewards.ts";
import {
    hasBoughtPack,
    UNPAID_REQUESTS_AT_ONCE,
} from "@shared/billing/wallet-holds.ts";
import { isCommunityEndpointOwnerAllowed } from "@shared/community-endpoints.ts";
import * as schema from "@shared/db/better-auth.ts";
import {
    apikey as apikeyTable,
    rewards as rewardsTable,
    user as userTable,
} from "@shared/db/better-auth.ts";
import { fixLink, type RefusalContext } from "@shared/http/fix-link.ts";
import {
    PermissionRequiredError,
    permissionRequired,
} from "@shared/http/permission-required-error.ts";
import { validator } from "@shared/middleware/validator.ts";
import { actionRateLimit, limit, rateLimit } from "@shared/rate-limit.ts";
import {
    keyAllowsModelPermissions,
    toModelPermissions,
} from "@shared/registry/model-permissions.ts";
import { and, desc, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";
import type { Env } from "../env.ts";
import { auth } from "../middleware/auth.ts";
import { keyCreationGate } from "../middleware/key-creation-gate.ts";
import {
    claimActionCooldown,
    limitAccountAction,
} from "../services/action-cooldown.ts";
