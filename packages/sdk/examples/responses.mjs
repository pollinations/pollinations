// Two turns against /v1/responses with @pollinations/sdk, from Node.
// Run: npm run build && POLLINATIONS_API_KEY=... node examples/responses.mjs
import { Pollinations } from "../dist/index.js";

const pollinations = new Pollinations();

// 1. A streamed reply. The native events pass through, so the final
//    response.completed event still carries the response and its usage.
const events = await pollinations.responsesStream({
    model: "openai",
    input: "Write a one-line haiku about rain.",
});
for await (const event of events) {
    if (event.type === "response.output_text.delta") {
        process.stdout.write(String(event.delta));
    }
    if (event.type === "response.completed") {
        console.log("\nusage:", JSON.stringify(event.response.usage));
    }
}

// 2. A two-turn function call: the second turn sends the tool result back with
//    the call_id from the first turn's function_call item.
const tools = [
    {
        type: "function",
        name: "get_weather",
        description: "Current weather for a city",
        parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
        },
    },
];
const prompt = "What is the weather in Paris? Use the tool.";

const first = await pollinations.responses({
    model: "openai",
    instructions: "Call the tool instead of guessing.",
    input: prompt,
    tools,
});
const call = first.output.find((item) => item.type === "function_call");
console.log(
    "\nfunction_call:",
    call.name,
    call.arguments,
    "call_id:",
    call.call_id,
);

const second = await pollinations.responses({
    model: "openai",
    input: [
        { type: "message", role: "user", content: prompt },
        call,
        {
            type: "function_call_output",
            call_id: call.call_id,
            output: JSON.stringify({ temp_c: 14, sky: "cloudy" }),
        },
    ],
    tools,
});
const answer = second.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text)
    .join("");
console.log("answer:", answer);
console.log("usage:", JSON.stringify(second.usage));
