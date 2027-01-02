import { z } from "zod";

// GBIF's public API needs no key; the backbone taxonomy is CC BY 4.0.
const API_ROOT = "https://api.gbif.org/v1";
const RANKS = [
    "kingdom",
    "phylum",
    "class",
    "order",
    "family",
    "genus",
    "species",
];

export const gbifTools = [
    [
        "gbif_species",
        "Match a scientific name (genus, species or other taxon, typos tolerated) against the GBIF backbone taxonomy. Returns the matched name, rank, accepted classification, English common names, the number of GBIF occurrence records and the GBIF page. Synonyms resolve to their accepted taxon. Common names are not matched; translate them to a scientific name first.",
        {
            name: z
                .string()
                .trim()
                .min(2)
                .max(200)
                .describe(
                    "Scientific name such as `Puma concolor` or `Quercus`",
                ),
        },
        async ({ name }, fetchJson) => {
            const match = await fetchJson(
                `${API_ROOT}/species/match?name=${encodeURIComponent(name)}`,
            );
            if (match.matchType === "NONE")
                throw new Error(
                    `No GBIF backbone match for "${name}"; use a scientific name`,
                );
            const key = match.acceptedUsageKey ?? match.usageKey;
            const [occurrences, vernacular] = await Promise.all([
                fetchJson(`${API_ROOT}/occurrence/count?taxonKey=${key}`),
                fetchJson(
                    `${API_ROOT}/species/${key}/vernacularNames?limit=100`,
                ),
            ]);
            return {
                key,
                matchedName: match.scientificName,
                matchType: match.matchType,
                confidence: match.confidence,
                status: match.status,
                rank: match.rank,
                classification: Object.fromEntries(
                    RANKS.filter((rank) => match[rank]).map((rank) => [
                        rank,
                        match[rank],
                    ]),
                ),
                englishNames: [
                    ...new Set(
                        vernacular.results
                            .filter((v) => v.language === "eng")
                            .map((v) => v.vernacularName),
                    ),
                ].slice(0, 10),
                occurrences,
                url: `https://www.gbif.org/species/${key}`,
            };
        },
    ],
    [
        "gbif_occurrences",
        "Search GBIF occurrence records for a taxon, country or year. Returns the total matching count plus mapped observations with country, coordinates, date, basis, dataset and each record's license (some licenses restrict commercial reuse). GBIF caps offset + limit at 100001. Use `gbif_species` first to confirm a scientific name or get its GBIF species key.",
        {
            scientific_name: z
                .string()
                .trim()
                .min(2)
                .max(200)
                .optional()
                .describe(
                    "Scientific name such as `Puma concolor`; cannot be combined with `species_key`",
                ),
            species_key: z
                .number()
                .int()
                .positive()
                .max(2147483647)
                .optional()
                .describe(
                    "GBIF taxon key returned as `key` by `gbif_species`; searches that taxon and its descendants",
                ),
            country: z
                .string()
                .trim()
                .regex(/^[A-Za-z]{2}$/)
                .optional()
                .describe(
                    "Two-letter ISO 3166-1 country code such as `US` or `BR`",
                ),
            year: z
                .number()
                .int()
                .min(1000)
                .max(9999)
                .optional()
                .describe("Four-digit observation year such as `2024`"),
            with_coordinates: z
                .boolean()
                .default(true)
                .describe(
                    "Only records with coordinates (default true); false includes records without coordinates",
                ),
            limit: z.number().int().min(1).max(25).default(10),
            offset: z.number().int().min(0).max(100000).default(0),
        },
        async (
            {
                scientific_name,
                species_key,
                country,
                year,
                with_coordinates,
                limit,
                offset,
            },
            fetchJson,
        ) => {
            if (scientific_name && species_key !== undefined)
                throw new Error(
                    "Provide either scientific_name or species_key, not both",
                );
            if (!scientific_name && species_key === undefined && !country)
                throw new Error(
                    "Provide at least one of scientific_name, species_key, or country",
                );
            // GBIF rejects any request whose offset + limit exceeds 100001,
            // e.g. the last page offset=100000 with limit=25.
            if (offset + limit > 100001)
                throw new Error(
                    `GBIF caps offset + limit at 100001; offset ${offset} with limit ${limit} is ` +
                        `${offset + limit} (use a lower offset or limit)`,
                );
            const params = new URLSearchParams({
                limit: String(limit),
                offset: String(offset),
            });
            if (scientific_name) params.set("scientificName", scientific_name);
            if (species_key !== undefined)
                params.set("taxonKey", String(species_key));
            if (country) params.set("country", country.toUpperCase());
            if (year !== undefined) params.set("year", String(year));
            if (with_coordinates) params.set("hasCoordinate", "true");
            const data = await fetchJson(
                `${API_ROOT}/occurrence/search?${params}`,
            );
            return {
                count: data.count ?? null,
                offset: data.offset ?? offset,
                limit: data.limit ?? limit,
                endOfRecords: Boolean(data.endOfRecords),
                occurrences: (data.results ?? []).map((record) => ({
                    key: record.key,
                    species: record.species ?? null,
                    scientificName: record.scientificName ?? null,
                    acceptedScientificName:
                        record.acceptedScientificName ?? null,
                    country: record.country ?? null,
                    countryCode: record.countryCode ?? null,
                    decimalLatitude: record.decimalLatitude ?? null,
                    decimalLongitude: record.decimalLongitude ?? null,
                    coordinateUncertaintyInMeters:
                        record.coordinateUncertaintyInMeters ?? null,
                    eventDate: record.eventDate ?? null,
                    year: record.year ?? null,
                    basisOfRecord: record.basisOfRecord ?? null,
                    datasetKey: record.datasetKey ?? null,
                    datasetName: record.datasetName ?? null,
                    institutionCode: record.institutionCode ?? null,
                    collectionCode: record.collectionCode ?? null,
                    catalogNumber: record.catalogNumber ?? null,
                    occurrenceStatus: record.occurrenceStatus ?? null,
                    license: record.license ?? null,
                    url: `https://www.gbif.org/occurrence/${record.key}`,
                })),
            };
        },
    ],
];
