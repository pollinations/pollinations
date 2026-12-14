/**
 * Responses API from Node: a streamed reply, then a two-turn function call.
 *
 *   POLLINATIONS_API_KEY=sk_... node packages/sdk/examples/responses-function-call.mjs
 */
import { Pollinations } from "../dist/index.js";

const client = new Pollinations({
    apiKey: process.env.POLLINATIONS_API_KEY,
});

const model = "openai/gpt-5.4-nano";

// 1. Streamed reply: the generator yields the native Responses events.
process.stdout.write("stream: ");
for await (const event of client.responsesStream({
    model,
    input: "Reply with one short sentence about Paris.",
})) {
    if (event.type === "response.output_text.delta") {
        process.stdout.write(event.delta);
    }
    if (event.type === "response.completed") {
        console.log(`\nusage: ${event.response.usage.total_tokens} tokens`);
    }
}

// 2. Two-turn function call. Turn one asks for the tool.
const weather = {
    type: "function",
    name: "get_weather",
    description: "Get the weather for a city.",
    parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
    },
};

const first = await client.responses({
    model,
    tools: [weather],
    toolChoice: "required",
    input: "What is the weather in Oslo?",
});
const call = first.output.find((item) => item.type === "function_call");
console.log(
    `\ntool call: ${call.name}(${call.arguments}) call_id=${call.call_id}`,
);

// Turn two sends the result back with the call id, so the model can answer.
// The API is stateless: resend the items of turn one, then the result.
const second = await client.responses({
    model,
    tools: [weather],
    input: [
        { role: "user", content: "What is the weather in Oslo?" },
        call,
        {
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify({ city: "Oslo", celsius: 4, sky: "cloudy" }),
        },
    ],
});
console.log(`\nanswer: ${second.output.at(-1).content.at(-1).text}`);
console.log(`usage: ${second.usage.total_tokens} tokens`);
