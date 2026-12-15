import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchJsonWithAuth,
} from "../utils/coreUtils.js";

async function decide(params, context) {
    requireApiKey(context);

    const { state, questions, model } = params;
    const body = { state, questions };
    if (model) body.model = model;

    const result = await fetchJsonWithAuth(
        buildUrl("/alpha/decisions"),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        },
        context,
    );

    if (!result?.answers) {
        throw new Error("Invalid decision response");
    }

    return createMCPResponse([createTextContent(result, true)]);
}

export const decisionTools = [
    [
        "decide",
        "Answer typed questions (choice, score, noul) about a state using a decision model.",
        {
            state: z.any().describe("State the questions are about"),
            questions: z.record(z.any()).describe("Named questions to answer"),
            model: z
                .string()
                .optional()
                .describe(
                    "Decision model. Use listModels with type=text for the live list",
                ),
        },
        decide,
    ],
];
