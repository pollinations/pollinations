import {
    buildUsageHeaders,
    openaiUsageToUsage,
} from "@shared/registry/usage-headers.ts";
import type {
    CreateDecisionRequest,
    CreateDecisionResponse,
} from "@shared/schemas/decisions.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { withModelFallbackResponse } from "../../fallback.ts";
import { requireModelAttemptAccess } from "../../utils/generation-access.ts";
import { textAttemptCost } from "../../utils/wallet-hold.ts";
import { syncTextEnvironment } from "../environment.js";
import { throwTextError } from "../errors.js";
import {
    decisionCompletionUsage,
    requestDecision,
} from "../systemOneClient.js";
import { resolveModelConfig } from "../utils/modelResolver.js";

/**
 * Native decisions route. The body is already the provider's own shape, so
 * nothing is transformed on the way out; on the way back the provider's
 * response is re-keyed to our model identity and billed through usage headers
 * like the other non-OpenAI response bodies (transcriptions, TTS).
 */
export async function generateDecision(c: Context<Env>): Promise<Response> {
    const { state, questions } = c.req.valid(
        "json" as never,
    ) as CreateDecisionRequest;

    syncTextEnvironment(c.env);
    c.set("attemptCost", ({ definition }) =>
        textAttemptCost(definition, { state, questions }),
    );
    return withModelFallbackResponse(
        c.var.model,
        async (candidate) => {
            const { options } = resolveModelConfig([], {
                model: candidate.id,
            });
            const { result, requestUrl, reportedCost } = await requestDecision(
                { state, questions },
                options,
            );
            c.set("upstreamRequestUrl", requestUrl);
            const selectedModel = c.var.model.requested.includes(",")
                ? candidate.entry
                : undefined;

            const body: CreateDecisionResponse = {
                id: `dec-${crypto.randomUUID()}`,
                // The registry owns public model identity: the provider answers with
                // its own dated build id, which is not a name callers can request.
                model: selectedModel?.id ?? c.var.model.resolved,
                provider:
                    (selectedModel?.definition ?? c.var.model.definition)
                        .publisher ?? "",
                answers: result.answers as CreateDecisionResponse["answers"],
                usage: {
                    input_tokens: result.usage.input_tokens,
                    output_tokens: result.usage.output_tokens,
                },
            };

            const headers = buildUsageHeaders(
                candidate.id,
                openaiUsageToUsage(decisionCompletionUsage(result.usage)),
            );
            if (reportedCost !== undefined) {
                c.var.track?.overrideResponseTracking(
                    Response.json(
                        {
                            ...body,
                            usage: { ...body.usage, cost: reportedCost },
                        },
                        { headers },
                    ),
                );
            }
            return Response.json(body, { headers });
        },
        c.var.track?.attempts,
        (candidate) => requireModelAttemptAccess(c, candidate),
    ).catch(throwTextError);
}
