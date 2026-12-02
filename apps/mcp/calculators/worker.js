import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { baseTools } from "./tools/bases.js";
import { calendarTools } from "./tools/calendar.js";
import { checkDigitTools } from "./tools/checkdigit.js";
import { colorTools } from "./tools/color.js";
import { combinatoricsTools } from "./tools/combinatorics.js";
import { contrastTools } from "./tools/contrast.js";
import { currencyTools } from "./tools/currency.js";
import { diffTools } from "./tools/diff.js";
import { expressionTools } from "./tools/expression.js";
import { factorTools } from "./tools/factor.js";
import { fractionTools } from "./tools/fraction.js";
import { geoTools } from "./tools/geo.js";
import { geohashTools } from "./tools/geohash.js";
import { hashTools } from "./tools/hash.js";
import { integerTools } from "./tools/integer.js";
import { loanTools } from "./tools/loan.js";
import { modularTools } from "./tools/modular.js";
import { qrTools } from "./tools/qr.js";
import { roboticsTools } from "./tools/robotics.js";
import { rruleTools } from "./tools/rrule.js";
import { statsTools } from "./tools/stats.js";
import { timeTools } from "./tools/time.js";
import { unicodeTools } from "./tools/unicode.js";
import { unitTools } from "./tools/units.js";
import { versionTools } from "./tools/versions.js";

const handler = createMcpHandler(
    () => {
        const server = new McpServer(
            { name: "calculators-mcp", title: "Calculators", version: "0.1.0" },
            { capabilities: { tools: {} } },
        );
        for (const [name, description, shape, run] of [
            ...timeTools,
            ...contrastTools,
            ...unicodeTools,
            ...qrTools,
            ...currencyTools,
            ...hashTools,
            ...baseTools,
            ...checkDigitTools,
            ...integerTools,
            ...loanTools,
            ...diffTools,
            ...fractionTools,
            ...versionTools,
            ...calendarTools,
            ...geoTools,
            ...colorTools,
            ...roboticsTools,
            ...rruleTools,
            ...geohashTools,
            ...statsTools,
            ...unitTools,
            ...expressionTools,
            ...factorTools,
            ...modularTools,
            ...combinatoricsTools,
        ]) {
            server.registerTool(
                name,
                {
                    description,
                    inputSchema: z.object(shape),
                    annotations: {
                        readOnlyHint: true,
                        openWorldHint: name.startsWith("currency_"),
                    },
                },
                async (args) => {
                    const result = await run(args);
                    return {
                        content: [
                            {
                                type: "text",
                                text:
                                    typeof result === "string"
                                        ? result
                                        : JSON.stringify(result),
                            },
                        ],
                    };
                },
            );
        }
        return server;
    },
    { legacy: "stateless" },
);

// Private service binding only. Gen owns authentication, quotas and batch rejection.
export default {
    fetch(request) {
        return new URL(request.url).pathname === "/"
            ? handler.fetch(request)
            : new Response("Not found", { status: 404 });
    },
};
