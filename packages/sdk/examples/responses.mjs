// Streams a reply, then runs a two-turn function call.
// POLLINATIONS_API_KEY=... node examples/responses.mjs (after `npm run build`)
import { responses, responsesStream } from "@pollinations/sdk";

const model = process.env.MODEL || "openai/gpt-5.4-nano";

for await (const event of responsesStream({
    model,
    input: "Explain recursion in one sentence.",
})) {
    if (event.type === "response.output_text.delta")
        process.stdout.write(event.delta);
    if (
        event.type === "response.completed" ||
        event.type === "response.incomplete"
    )
        console.log(
            `\n${event.response.status}, usage:`,
            event.response.usage?.total_tokens,
            "tokens",
        );
}

const getWeather = ({ city }) => ({ city, celsius: 21, sky: "clear" });
const request = {
    model,
    tools: [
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
    ],
    include: ["reasoning.encrypted_content"],
};
const input = [{ role: "user", content: "What is the weather in Paris?" }];

const first = await responses({ ...request, input, toolChoice: "required" });
input.push(...first.output);
for (const call of first.output.filter((i) => i.type === "function_call")) {
    console.log("call:", call.name, call.arguments);
    input.push({
        type: "function_call_output",
        call_id: call.call_id,
        output: JSON.stringify(getWeather(JSON.parse(call.arguments))),
    });
}

const second = await responses({ ...request, input });
for (const item of second.output)
    if (item.type === "message")
        console.log(item.content.map((part) => part.text).join(""));
