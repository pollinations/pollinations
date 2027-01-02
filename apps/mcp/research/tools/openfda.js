import { z } from "zod";

const API_ROOT = "https://api.fda.gov/drug/label.json";
const MAX_TEXT = 1200;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 .,+'()/-]*$/;

function cleanStrings(value) {
    if (!Array.isArray(value)) return [];
    return [
        ...new Set(
            value
                .filter((entry) => typeof entry === "string")
                .map((entry) => entry.replace(/\s+/g, " ").trim())
                .filter(Boolean),
        ),
    ];
}

function labelText(value) {
    if (!Array.isArray(value)) return null;
    const text = value
        .filter((entry) => typeof entry === "string")
        .map((entry) => entry.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" ");
    if (!text) return null;
    return text.length > MAX_TEXT
        ? `${text.slice(0, MAX_TEXT).trimEnd()}...`
        : text;
}

function labelSummary(record) {
    const openfda =
        record.openfda && typeof record.openfda === "object"
            ? record.openfda
            : {};
    return {
        id: record.id ?? null,
        setId: record.set_id ?? null,
        brandNames: cleanStrings(openfda.brand_name),
        genericNames: cleanStrings(openfda.generic_name),
        manufacturers: cleanStrings(openfda.manufacturer_name),
        productTypes: cleanStrings(openfda.product_type),
        routes: cleanStrings(openfda.route),
        purpose: labelText(record.purpose),
        indicationsAndUsage: labelText(record.indications_and_usage),
        dosageAndAdministration: labelText(record.dosage_and_administration),
        warnings: labelText(record.warnings),
    };
}

export const openFdaTools = [
    [
        "openfda_drug_label",
        "Search US FDA drug labels by brand or generic name, e.g. Advil or metformin. Returns matching label identifiers, brand and generic names, manufacturer, product type, route, purpose, indications, dosage and warnings. Long label sections are truncated to 1,200 characters. Public FDA label archive, not medical advice; OpenFDA rate-limits keyless requests.",
        {
            name: z
                .string()
                .trim()
                .min(1)
                .max(80)
                .regex(
                    NAME,
                    "Use a drug brand or generic name with letters, digits, spaces and simple punctuation only.",
                )
                .describe(
                    'Drug brand or generic name, e.g. "Advil" or "metformin"',
                ),
            limit: z
                .number()
                .int()
                .min(1)
                .max(5)
                .default(3)
                .describe("Maximum labels to return (1-5)"),
        },
        async ({ name, limit }, fetchJson) => {
            const url = new URL(API_ROOT);
            url.searchParams.set(
                "search",
                `openfda.brand_name:"${name}" OR openfda.generic_name:"${name}"`,
            );
            url.searchParams.set("limit", String(limit));
            let data;
            try {
                data = await fetchJson(url);
            } catch (error) {
                if (/HTTP 404\b/.test(error.message))
                    throw new Error(
                        `No FDA drug label matched "${name}". Try a brand or generic name such as "ibuprofen".`,
                    );
                throw error;
            }
            if (!Array.isArray(data?.results))
                throw new Error(
                    "OpenFDA returned an unexpected response; try a specific drug name.",
                );
            const results = data.results.slice(0, limit);
            const total = Number.isFinite(data.meta?.results?.total)
                ? data.meta.results.total
                : results.length;
            return {
                query: name,
                total,
                results: results.map(labelSummary),
            };
        },
    ],
];
