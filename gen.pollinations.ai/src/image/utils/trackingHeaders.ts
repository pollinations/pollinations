/**
 * Utility for building tracking headers for the enter service
 */

import type { PricingInput, Usage } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    PROVIDER_BILLING_HEADERS,
} from "@shared/registry/usage-headers.ts";

export interface TrackingData {
    actualModel?: string;
    usage: Usage & Record<string, unknown>; // Allow extra fields like totalTokenCount
    providerBilling?: PricingInput["providerBilling"];
    /** Provider-reported pricing facts that replace the request's estimate. */
    pricingInput?: PricingInput;
    /** The provider's own ID for the call, recorded on the generation event. */
    upstreamRequestId?: string;
}

/**
 * Build tracking headers for the enter service.
 * Passes provider-reported usage directly to buildUsageHeaders.
 */
export function buildTrackingHeaders(
    model: string,
    trackingData: TrackingData,
): Record<string, string> {
    if (!trackingData?.usage) {
        throw new Error(`Missing billable usage for ${model}`);
    }
    const modelUsed = trackingData?.actualModel || model;
    const headers = buildUsageHeaders(modelUsed, trackingData.usage);
    if (trackingData.providerBilling) {
        headers[PROVIDER_BILLING_HEADERS.units] = String(
            trackingData.providerBilling.units,
        );
        headers[PROVIDER_BILLING_HEADERS.unitCost] = String(
            trackingData.providerBilling.unitCost,
        );
    }
    if (!Object.keys(headers).some((header) => header.startsWith("x-usage-"))) {
        throw new Error(`Missing billable usage for ${model}`);
    }
    return headers;
}
