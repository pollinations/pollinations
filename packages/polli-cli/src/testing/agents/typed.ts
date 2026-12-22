import { stepCountIs } from "ai";
import type { Agent } from "../../../agent.js";

const agent: Agent = async ({ model, respond, mcp, pollinations }) => {
    const tools = await mcp.tools("pollinations");
    const listed = await mcp.listTools("pollinations");
    const ping = await pollinations("/v1/models");
    return respond({
        model: model("openai-fast"),
        instructions: `${listed.length} tools, models ${ping.status}`,
        tools,
        stopWhen: stepCountIs(4),
    });
};

export default agent;
