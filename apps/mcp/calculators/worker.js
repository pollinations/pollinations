import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { baseTools } from "./tools/bases.js";
import { calendarTools } from "./tools/calendar.js";
import { checkDigitTools } from "./tools/checkdigit.js";
import { checksumTools } from "./tools/checksum.js";
import { colorTools } from "./tools/color.js";
import { combinatoricsTools } from "./tools/combinatorics.js";
import { contrastTools } from "./tools/contrast.js";
import { currencyTools } from "./tools/currency.js";
import { diffTools } from "./tools/diff.js";
import { encodingTools } from "./tools/encoding.js";
import { expressionTools } from "./tools/expression.js";
import { factorTools } from "./tools/factor.js";
import { fractionTools } from "./tools/fraction.js";
import { geoTools } from "./tools/geo.js";
import { geohashTools } from "./tools/geohash.js";
import { hashTools } from "./tools/hash.js";
import { identityTools } from "./tools/identity.js";
import { integerTools } from "./tools/integer.js";
import { levenshteinTools } from "./tools/levenshtein.js";
import { loanTools } from "./tools/loan.js";
import { modularTools } from "./tools/modular.js";
import { qrTools } from "./tools/qr.js";
import { roboticsTools } from "./tools/robotics.js";
import { rruleTools } from "./tools/rrule.js";
import { statsTools } from "./tools/stats.js";
import { textTools } from "./tools/text.js";
import { timeTools } from "./tools/time.js";
import { unicodeTools } from "./tools/unicode.js";
import { unitTools } from "./tools/units.js";
import { urlTools } from "./tools/url.js";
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
            ...checksumTools,
            ...identityTools,
            ...urlTools,
            ...levenshteinTools,
            ...encodingTools,
            ...textTools,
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
                    const text =
                        typeof result === "string"
                            ? result
                            : JSON.stringify(result);
                    // Same output ceiling as the research worker: refuse the
                    // whole result instead of shipping a partial or oversized
                    // payload back through Gen.
                    if (new TextEncoder().encode(text).length > 512 * 1024)
                        throw new Error(
                            "Result exceeds 512 KiB; narrow the inputs. No partial result returned.",
                        );
                    return {
                        content: [{ type: "text", text }],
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
