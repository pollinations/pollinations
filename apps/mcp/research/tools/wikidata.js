// Adapted from gggff123's #18065; grouped under the shared private Worker.
import { z } from "zod";
import { fetchJson } from "../fetch.js";

const API_ROOT = "https://www.wikidata.org";
const MAX_RESOLVED_LABELS = 40;

// Wikidata entities live in different namespaces on the site: items under
// /wiki/Q..., properties under /wiki/Property:P..., and lexemes under
// /wiki/Lexeme:L.... A bare /wiki/P31 or /wiki/L123 returns 404.
export function wikidataPageUrl(id) {
    const prefix = /^P\d+$/.test(id)
        ? "Property:"
        : /^L\d+$/.test(id)
          ? "Lexeme:"
          : "";
    return `${API_ROOT}/wiki/${prefix}${id}`;
}
// The caller's Pollinations key authenticates the proxy. Wikidata is public,
// so the key is never forwarded upstream.

// BCP 47 variants can carry digits, such as es-419 for Latin American
// Spanish, and Wikidata stores labels and descriptions under them.
const languageSchema = z
    .string()
    .min(2)
    .max(16)
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
    .describe(
        "Wikidata language code, for example en, de, zh-hans, or es-419.",
    );

// Wikidata stores many labels under the base language (zh) while its site
// language is a variant (zh-hans), so try the exact code, the base language,
// and English before settling for whatever single label came back.
function languageChain(language) {
    return [...new Set([language, language.split("-")[0], "en"])];
}

function pickLanguage(labels, language) {
    for (const code of languageChain(language)) {
        const value = labels?.[code]?.value;
        if (value) return value;
    }
    return Object.values(labels ?? {})[0]?.value ?? null;
}

function simplifyValue(snak) {
    const value = snak?.datavalue?.value;
    switch (snak?.datatype) {
        case "wikibase-item":
        case "wikibase-property":
        case "wikibase-lexeme":
        case "wikibase-form":
        case "wikibase-sense":
            return { id: value.id };
        case "time":
            return {
                time: value.time,
                precision: value.precision,
                calendar: value.calendarmodel,
            };
        case "quantity":
            return {
                amount: value.amount,
                unit: value.unit === "1" ? null : value.unit,
            };
        case "monolingualtext":
            return { text: value.text, language: value.language };
        case "globecoordinate":
            return {
                latitude: value.latitude,
                longitude: value.longitude,
                precision: value.precision,
            };
        default:
            return value;
    }
}

async function fetchLabels(ids, language) {
    if (ids.length === 0) return {};
    try {
        const url = new URL(`${API_ROOT}/w/api.php`);
        url.search = new URLSearchParams({
            action: "wbgetentities",
            ids: ids.join("|"),
            props: "labels",
            languages: languageChain(language).join("|"),
            format: "json",
            origin: "*",
        }).toString();
        const data = await fetchJson(url, "Wikidata labels");
        const labels = {};
        for (const id of ids) {
            const label = pickLanguage(data?.entities?.[id]?.labels, language);
            if (label) labels[id] = label;
        }
        return labels;
    } catch {
        // Labels are a convenience; the entity itself is still useful.
        return {};
    }
}

// Wikidata marks the best value, usually the current one, as preferred, but
// returns statements in storage order, where it is often the last of dozens.
const rankOrder = ({ rank }) => ({ preferred: 0, deprecated: 2 })[rank] ?? 1;

// A value such as a population means little without its date.
const TIME_QUALIFIERS = {
    point_in_time: "P585",
    start_time: "P580",
    end_time: "P582",
};
const statementDates = (qualifiers = {}) =>
    Object.fromEntries(
        Object.entries(TIME_QUALIFIERS).flatMap(([name, property]) => {
            const snak = qualifiers[property]?.[0];
            return snak?.datavalue ? [[name, simplifyValue(snak)]] : [];
        }),
    );

export const wikidataTools = [
    [
        "search_entities",
        "Find Wikidata items or properties by name and return their ids, labels, and descriptions. Use the id with get_entity to read claims.",
        {
            query: z
                .string()
                .min(1)
                .max(200)
                .describe(
                    "Name or words to search for, for example Ada Lovelace.",
                ),
            language: languageSchema.default("en"),
            type: z
                .enum(["item", "property", "lexeme"])
                .default("item")
                .describe("Kind of entity to search for."),
            limit: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe("Maximum number of matches."),
        },
        async ({ query, language, type, limit }) => {
            const url = new URL(`${API_ROOT}/w/api.php`);
            url.search = new URLSearchParams({
                action: "wbsearchentities",
                search: query,
                language,
                uselang: language,
                type,
                limit: String(limit),
                format: "json",
                origin: "*",
            }).toString();
            const data = await fetchJson(url, "Wikidata search");
            // Wikidata answers HTTP 200 with an error body, for example for an
            // unknown language code.
            if (data.error)
                throw new Error(
                    data.error.info ?? "Wikidata rejected the search.",
                );
            return {
                query,
                language,
                results: (data.search ?? []).map((item) => ({
                    id: item.id,
                    label: item.label ?? null,
                    description: item.description ?? null,
                    aliases: item.aliases ?? [],
                    // concepturi is the http:// entity URI; link the page as
                    // get_entity does.
                    url: wikidataPageUrl(item.id),
                })),
            };
        },
    ],
    [
        "get_entity",
        "Read one Wikidata entity: label, description, aliases, Wikipedia link, and claims. Optionally restrict claims to up to five property ids and cap statements per property; Wikidata's preferred values, usually the current ones, come first. Claims include their dates when Wikidata has them. Large unfiltered entities may require a narrower property selection.",
        {
            id: z
                .string()
                .regex(/^[A-Za-z]\d{1,10}$/)
                .describe(
                    "Entity id such as Q42 for an item or P31 for a property.",
                ),
            language: languageSchema.default("en"),
            properties: z
                .array(z.string().regex(/^P\d{1,10}$/))
                .min(1)
                .max(5)
                .optional()
                .describe(
                    'Only return these claim properties, for example ["P31", "P106"].',
                ),
            max_claims_per_property: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe("Maximum statements to return per property."),
            resolve_labels: z
                .boolean()
                .default(true)
                .describe(
                    "Resolve labels for up to 40 item ids referenced by the returned claims.",
                ),
        },
        async ({
            id,
            language,
            properties,
            max_claims_per_property,
            resolve_labels,
        }) => {
            const entityId = id.toUpperCase();
            // Wikidata sitelinks use the base language, not a variant such as
            // zh-hans or pt-br, so ask for the base language as well. Without
            // it the response omits zhwiki entirely and the fallback below can
            // only reach enwiki.
            const baseLanguage = language.split("-")[0];
            const sitefilter = [
                ...new Set([
                    `${language}wiki`,
                    `${baseLanguage}wiki`,
                    "enwiki",
                ]),
            ].join("|");
            const metadataUrl = new URL(`${API_ROOT}/w/api.php`);
            metadataUrl.search = new URLSearchParams({
                action: "wbgetentities",
                ids: entityId,
                props: "labels|descriptions|aliases|sitelinks/urls",
                languages: languageChain(language).join("|"),
                sitefilter,
                format: "json",
                origin: "*",
            });
            const data = await fetchJson(metadataUrl);
            if (data.error)
                throw new Error(
                    data.error.info ?? "Wikidata rejected the entity request.",
                );
            const entity = data?.entities?.[entityId];
            if (!entity || entity.missing !== undefined) {
                throw new Error(`No Wikidata entity ${entityId}.`);
            }

            // Metadata resolves merged IDs, but wbgetclaims rejects redirects.
            const canonicalId = entity.id ?? entityId;

            // wbgetclaims can filter one property before returning data. Fetching
            // metadata separately avoids downloading every language and sitelink.
            const claimGroups = [];
            for (const property of properties ?? [undefined]) {
                const url = new URL(`${API_ROOT}/w/api.php`);
                url.search = new URLSearchParams({
                    action: "wbgetclaims",
                    entity: canonicalId,
                    format: "json",
                    origin: "*",
                    ...(property ? { property } : {}),
                });
                const result = await fetchJson(url);
                if (result.error)
                    throw new Error(
                        result.error.info ??
                            "Wikidata rejected the claims request.",
                    );
                claimGroups.push(result.claims ?? {});
            }
            entity.claims = Object.assign({}, ...claimGroups);
            const wanted = properties ? new Set(properties) : null;
            const claims = {};
            const referencedIds = new Set();
            for (const [property, statements] of Object.entries(
                entity.claims ?? {},
            )) {
                if (wanted && !wanted.has(property)) continue;
                const values = [];
                // Snaks without a datavalue (novalue/somevalue) produce no
                // returned claim, so they must not consume the caller's cap.
                for (const statement of statements
                    .filter((statement) => statement.mainsnak?.datavalue)
                    .sort((a, b) => rankOrder(a) - rankOrder(b))
                    .slice(0, max_claims_per_property)) {
                    const value = simplifyValue(statement.mainsnak);
                    if (value?.id) referencedIds.add(value.id);
                    values.push({
                        value,
                        rank: statement.rank,
                        ...statementDates(statement.qualifiers),
                    });
                }
                if (values.length > 0) claims[property] = values;
            }

            const sitelink =
                entity.sitelinks?.[`${language}wiki`] ??
                entity.sitelinks?.[`${baseLanguage}wiki`] ??
                entity.sitelinks?.enwiki;
            const referenced_labels = resolve_labels
                ? await fetchLabels(
                      [...referencedIds].slice(0, MAX_RESOLVED_LABELS),
                      language,
                  )
                : {};

            return {
                id: canonicalId,
                type: entity.type ?? null,
                label: pickLanguage(entity.labels, language),
                description: pickLanguage(entity.descriptions, language),
                aliases: (
                    languageChain(language)
                        .map((code) => entity.aliases?.[code])
                        // An empty variant list must not hide the base language.
                        .find((list) => list?.length) ?? []
                ).map((alias) => alias.value),
                url: wikidataPageUrl(canonicalId),
                wikipedia: sitelink
                    ? {
                          title: sitelink.title,
                          url: sitelink.url ?? null,
                      }
                    : null,
                claims,
                referenced_labels,
                returned_properties: Object.keys(claims).length,
            };
        },
    ],
];
