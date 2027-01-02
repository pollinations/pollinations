import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { archLinuxTools } from "./tools/archlinux.js";
import { cpanTools } from "./tools/cpan.js";
import { dockerTools } from "./tools/docker.js";
import { fdroidTools } from "./tools/fdroid.js";
import { hfTools } from "./tools/huggingface.js";
import { lifecycleTools } from "./tools/lifecycle.js";
import { nugetTools } from "./tools/nuget.js";
import { osvTools } from "./tools/osv.js";
import { packageTools } from "./tools/packages.js";
import { spdxTools } from "./tools/spdx.js";
import { terraformTools } from "./tools/terraform.js";
import { wordpressTools } from "./tools/wordpress.js";

const handler = createMcpHandler(
    () => {
        const server = new McpServer(
            { name: "packages-mcp", title: "Packages", version: "0.1.0" },
            { capabilities: { tools: {} } },
        );
        for (const [name, description, shape, run] of [
            ...archLinuxTools,
            ...dockerTools,
            ...cpanTools,
            ...nugetTools,
            ...packageTools,
            ...osvTools,
            ...hfTools,
            ...lifecycleTools,
            ...spdxTools,
            ...terraformTools,
            ...fdroidTools,
            ...wordpressTools,
        ]) {
            server.registerTool(
                name,
                {
                    description,
                    inputSchema: z.object(shape),
                    annotations: {
                        readOnlyHint: true,
                        idempotentHint: true,
                        openWorldHint: true,
                    },
                },
                async (args) => {
                    const text = JSON.stringify(await run(args));
                    if (new TextEncoder().encode(text).length > 512 * 1024)
                        throw new Error(
                            "Result exceeds 512 KiB; narrow the query. No partial result returned.",
                        );
                    return { content: [{ type: "text", text }] };
                },
            );
        }
        return server;
    },
    { legacy: "stateless" },
);

// Private binding only. Gen owns authentication, billing and batch rejection.
export default {
    fetch(request) {
        return new URL(request.url).pathname === "/"
            ? handler.fetch(request)
            : new Response("Not found", { status: 404 });
    },
};
