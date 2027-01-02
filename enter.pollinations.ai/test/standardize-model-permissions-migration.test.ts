import { env } from "cloudflare:test";
import {
    getRegistryModelDefinition,
    resolveModelName,
} from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";
import economicsRegistry from "../../operations/dashboards/economics/provider-registry.json";
import type { CanonicalModelTarget } from "../../operations/dashboards/economics/web/src/lib/providerRegistry";
import migrationSql from "../drizzle/0062_standardize-model-permissions.sql?raw";
import retireMercurySql from "../drizzle/0111_retire_mercury_permissions.sql?raw";

const modelMappings = [
    ...migrationSql.matchAll(/\('([^']+)', '([^']+)'\)/g),
].map((match) => [match[1], match[2]] as const);

it("keeps Economics September identities aligned with the reviewed public promotions", () => {
    const renames: Record<string, CanonicalModelTarget> =
        economicsRegistry.canonicalModelRenames;
    // Historical aliases can have earlier provider-specific meanings. The
    // public release contract is the unrestricted September promotion.
    for (const [oldId, newId] of modelMappings) {
        if (oldId === "zimage-fal") continue;
        const target = renames[oldId];
        const models =
            typeof target === "string"
                ? [target]
                : target
                      ?.filter(
                          (rule) =>
                              !rule.provider &&
                              rule.from <= "2026-09" &&
                              (!rule.until || rule.until >= "2026-09"),
                      )
                      .map((rule) => rule.model);
        expect(models, oldId).toEqual([newId]);
    }
    expect(renames).not.toHaveProperty("zimage-fal");
});

// Public canonical IDs immediately before this release. Keep this fixture
// independent of the SQL so omitting a migration statement fails the test.
const retiredPublicIds = [
    "claude",
    "flux-2-pro",
    "flux-2-flex",
    "gpt-live-transcribe",
    "wan-3.0",
    "claude-fable-5",
    "claude-fast",
    "claude-large",
    "claude-opus-4.6",
    "claude-opus-4.7",
    "claude-sonnet-5",
    "cohere-embed-v4",
    "command-a-plus",
    "csm-1b",
    "deepseek",
    "deepseek-pro",
    "dreamshaper",
    "eleven-dialogue",
    "eleven-multilingual-v2",
    "eleven-sfx",
    "eleven-voice-changer",
    "eleven-voice-isolator",
    "elevenflash",
    "elevenlabs",
    "elevenmusic",
    "flux",
    "gemini",
    "gemini-2",
    "gemini-3-flash",
    "gemini-fast",
    "gemini-flash-lite-3.5",
    "gemini-large",
    "gemini-search",
    "gemma",
    "gemma-4-31b",
    "glm",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-image-2",
    "gpt-oss",
    "gpt-realtime-2.1",
    "gpt-realtime-2.1-mini",
    "gpt-transcribe",
    "gptimage",
    "gptimage-large",
    "grok",
    "grok-4.6",
    "grok-imagine",
    "grok-imagine-image-2.0",
    "grok-imagine-pro",
    "grok-imagine-video-1.5",
    "grok-large",
    "grok-transcribe",
    "grok-video-pro",
    "happyhorse-1.1",
    "hyper3d-rodin",
    "ideogram-v4-balanced",
    "ideogram-v4-quality",
    "ideogram-v4-turbo",
    "inkling",
    "kimi",
    "kimi-code",
    "kimi-k3",
    "klein",
    "kokoro",
    "kontext",
    "krea",
    "laguna",
    "llama",
    "llama-maverick",
    "llama-scout",
    "longcat",
    "lyria-3-clip",
    "mercury",
    "midijourney",
    "midijourney-large",
    "mimo-v2.5",
    "mimo-v2.5-pro",
    "minimax",
    "minimax-h3",
    "minimax-m2.7",
    "mistral",
    "mistral-large",
    "mistral-small-3.2",
    "muse-glimmer",
    "muse-spark-1.2",
    "nanobanana",
    "nanobanana-2",
    "nanobanana-2-lite",
    "nanobanana-pro",
    "nemotron",
    "nova",
    "nova-canvas",
    "nova-fast",
    "nova-reel",
    "openai",
    "openai-3-large",
    "openai-3-small",
    "openai-audio",
    "openai-audio-large",
    "openai-fast",
    "openai-large",
    "p-image",
    "p-image-edit",
    "p-video",
    "perplexity",
    "perplexity-fast",
    "perplexity-reasoning",
    "qwen-coder",
    "qwen-coder-large",
    "qwen-image",
    "qwen-image-3",
    "qwen-large",
    "qwen-safety",
    "qwen-tts",
    "qwen-tts-instruct",
    "qwen-vision",
    "qwen-vision-pro",
    "qwen3-embedding-8b",
    "qwen3.7-flash",
    "qwen3.7-max",
    "qwen3.8-2.4t-a95b",
    "qwen3.8-max",
    "recraft-v4.1-vector",
    "scribe",
    "scribe-realtime",
    "seedance-2.0",
    "seedance-2.0-fast",
    "seedance-2.0-mini",
    "seedance-2.5",
    "seedance-pro",
    "seedream",
    "seedream-pro",
    "seedream5",
    "seedream5-pro",
    "stable-audio-3-large",
    "stable-audio-3-medium",
    "step-3.5-flash",
    "step-flash",
    "trellis-2",
    "universal-2",
    "universal-3.5-pro",
    "veo",
    "wan",
    "wan-fast",
    "wan-image",
    "wan-image-pro",
    "wan-pro",
    "whisper",
    "zimage",
    "fish-audio-s2.1-pro",
    "glm-5.3",
    "grok-tts",
    "nemotron-3.5-lightning",
    "qwen3.8-27b",
] as const;
// Preserve the migration's historical mappings for models removed from the live registry.
const retiredModelAliases: Record<string, string> = {
    "grok-imagine-pro": "x-ai/grok-imagine-image-quality",
    laguna: "poolside/laguna-s-2.1",
    longcat: "meituan/longcat-2.0",
    mercury: "inception/mercury-2",
    "mimo-v2.5": "xiaomi/mimo-v2.5",
    "mimo-v2.5-pro": "xiaomi/mimo-v2.5-pro",
    "nova-canvas": "amazon/nova-canvas-v1",
    "nova-reel": "amazon/nova-reel-v1",
    "qwen-vision-pro": "qwen/qwen3-vl-235b-a22b-thinking",
    "step-3.5-flash": "stepfun/step-3.5-flash",
};
const retiredCanonicalIds = new Set(Object.values(retiredModelAliases));
const historicalModelName = (id: string): string =>
    retiredModelAliases[id] ??
    (retiredCanonicalIds.has(id) ? id : resolveModelName(id));
const publishedMappings = retiredPublicIds.map(
    (id) => [id, historicalModelName(id)] as const,
);

const hiddenMappings = [["zimage-fal", "tongyi-mai/z-image-turbo"]] as const;

const retiredIds = modelMappings.map(([retired]) => retired);
const retiredSqlLiterals = retiredIds
    .map((modelId) => `'${modelId.replaceAll("'", "''")}'`)
    .join(", ");
const countRetiredSql = `
    SELECT count(DISTINCT api_key.id) AS count
    FROM canonical_rename_apikey AS api_key
    JOIN json_each(
        CASE WHEN json_valid(api_key.permissions) THEN api_key.permissions END,
        '$.models'
    ) AS model
    WHERE json_type(
        CASE WHEN json_valid(api_key.permissions) THEN api_key.permissions END,
        '$.models'
    ) = 'array'
      AND model.type = 'text'
      AND model.value IN (${retiredSqlLiterals})
`;

async function insertInChunks(
    statements: D1PreparedStatement[],
): Promise<void> {
    for (let index = 0; index < statements.length; index += 50) {
        await env.DB.batch(statements.slice(index, index + 50));
    }
}

async function runMigrationForTest(): Promise<void> {
    for (const statement of migrationSql.split(";")) {
        const sql = statement
            .trim()
            .replace(/\bapikey\b/g, "canonical_rename_apikey");
        const hasSql = sql
            .split("\n")
            .map((line) => line.trim())
            .some((line) => line !== "" && !line.startsWith("--"));
        if (hasSql) await env.DB.prepare(sql).run();
    }
}

it("removes only retired Mercury grants", async () => {
    const cases = [
        [
            '{"models":["text","inception/mercury-2","mercury-2","inception/mercury-3","image"],"machines":["read"]}',
            '{"models":["text","image"],"machines":["read"]}',
        ],
        [
            '{"models":["inception/mercury-2.5-preview","inception-mercury","mercury"]}',
            '{"models":[]}',
        ],
        ['{"models":["inception"]}', '{"models":[]}'],
        ['{"models":["text"],"other":["mercury"]}'],
        ['{"models":[null,"mercury"]}'],
        ['{"models":"mercury"}'],
        ['{"models":null}'],
        ["invalid mercury permissions"],
        [null],
    ] as const;
    await env.DB.prepare(
        "CREATE TABLE retire_mercury_apikey (id INTEGER PRIMARY KEY, permissions TEXT)",
    ).run();
    await env.DB.batch(
        cases.map(([before], id) =>
            env.DB.prepare(
                "INSERT INTO retire_mercury_apikey VALUES (?, ?)",
            ).bind(id, before),
        ),
    );
    const migrate = env.DB.prepare(
        retireMercurySql.replace(/\bapikey\b/g, "retire_mercury_apikey"),
    );
    expect((await migrate.run()).meta.changes).toBe(3);
    expect((await migrate.run()).meta.changes).toBe(0);
    const { results } = await env.DB.prepare(
        "SELECT permissions FROM retire_mercury_apikey ORDER BY id",
    ).all<{ permissions: string | null }>();
    expect(results.map(({ permissions }) => permissions)).toEqual(
        cases.map(([before, after]) => after ?? before),
    );
});

describe("standardize model permissions migration", () => {
    it("migrates every promoted canonical ID in one direct update", async () => {
        expect(publishedMappings).toHaveLength(158);
        // The migration already ran and is frozen, while later retirements
        // can turn one of its canonical IDs into an alias (Sonar Pro → Sonar).
        // Keys keep their access as long as the old ID and the ID it wrote
        // still resolve to the same model, so compare where both land today.
        expect(
            new Map(
                modelMappings.map(
                    ([oldId, newId]) =>
                        [oldId, historicalModelName(newId)] as const,
                ),
            ),
        ).toEqual(new Map([...publishedMappings, ...hiddenMappings]));
        expect(modelMappings).toHaveLength(159);
        expect(new Set(modelMappings.map(([retired]) => retired)).size).toBe(
            159,
        );
        expect(
            new Set(modelMappings.map(([, canonical]) => canonical)).size,
        ).toBe(158);
        expect(
            modelMappings.filter(
                ([, canonical]) => canonical === "tongyi-mai/z-image-turbo",
            ),
        ).toEqual([
            ["zimage", "tongyi-mai/z-image-turbo"],
            ["zimage-fal", "tongyi-mai/z-image-turbo"],
        ]);
        expect(migrationSql.match(/UPDATE apikey/g)).toHaveLength(1);
        expect(migrationSql).toContain("WITH renames(old_id, new_id)");
        expect(migrationSql).not.toContain("AS MATERIALIZED");
        for (const [retiredId, canonicalId] of modelMappings) {
            if (retiredModelAliases[retiredId]) {
                expect(canonicalId).toBe(retiredModelAliases[retiredId]);
                expect(() => resolveModelName(retiredId)).toThrow();
            } else if (retiredId !== "zimage-fal") {
                const currentId = resolveModelName(canonicalId);
                expect(resolveModelName(retiredId)).toBe(currentId);
                expect(getRegistryModelDefinition(currentId).aliases).toContain(
                    retiredId,
                );
            }
            expect(migrationSql).toContain(
                `('${retiredId}', '${canonicalId}')`,
            );
        }

        await env.DB.prepare(`
            CREATE TABLE canonical_rename_apikey (
                id TEXT PRIMARY KEY,
                permissions TEXT
            )
        `).run();
        await env.DB.prepare(`
            WITH RECURSIVE seq(x) AS (
                VALUES(1)
                UNION ALL
                SELECT x + 1 FROM seq WHERE x < 10000
            )
            INSERT INTO canonical_rename_apikey
            SELECT
                printf('unaffected-%06d', x),
                json_object('models', json_array('unknown-model', 'owner/community-model'), 'role', 'keep')
            FROM seq
        `).run();

        await insertInChunks(
            modelMappings.map(([retiredId], index) =>
                env.DB.prepare(
                    `INSERT INTO canonical_rename_apikey
                         VALUES (?, json_object('models', json_array(?), 'note', 'keep'))`,
                ).bind(`retired-${String(index).padStart(3, "0")}`, retiredId),
            ),
        );

        const [firstOld, firstCanonical] = modelMappings[0];
        const edgeRows = new Map<string, string | null>([
            [
                "all-renames-at-once",
                JSON.stringify({
                    models: [
                        ...modelMappings.map(([oldId]) => oldId),
                        ...modelMappings.map(([, newId]) => newId),
                        "owner/community-model",
                    ],
                    account: ["profile"],
                }),
            ],
            [
                "old-and-new",
                JSON.stringify({
                    models: [
                        "unknown-model",
                        firstOld,
                        "owner/community-model",
                        firstCanonical,
                        "owner/another-model",
                    ],
                    account: ["profile"],
                }),
            ],
            [
                "retired-elsewhere",
                JSON.stringify({ models: ["unknown-model"], note: firstOld }),
            ],
            ["missing-models", JSON.stringify({ note: retiredIds[1] })],
            ["non-array", JSON.stringify({ models: retiredIds[2] })],
            ["invalid-json", `{"models":["${retiredIds[3]}"]`],
            ["unrestricted", null],
        ]);
        await insertInChunks(
            [...edgeRows].map(([id, permissions]) =>
                env.DB.prepare(
                    "INSERT INTO canonical_rename_apikey VALUES (?, ?)",
                ).bind(id, permissions),
            ),
        );

        const affectedBefore = await env.DB.prepare(countRetiredSql).first<{
            count: number;
        }>();
        expect(affectedBefore?.count).toBe(modelMappings.length + 2);

        await runMigrationForTest();

        const retiredRows = await env.DB.prepare(`
            SELECT id, permissions
            FROM canonical_rename_apikey
            WHERE id GLOB 'retired-[0-9][0-9][0-9]'
            ORDER BY id
        `).all<{ id: string; permissions: string }>();
        expect(retiredRows.results).toHaveLength(modelMappings.length);
        for (const [index, [, canonicalId]] of modelMappings.entries()) {
            expect(JSON.parse(retiredRows.results[index].permissions)).toEqual({
                models: [canonicalId],
                note: "keep",
            });
        }

        const migratedEdges = await env.DB.prepare(`
            SELECT id, permissions
            FROM canonical_rename_apikey
            WHERE id NOT LIKE 'unaffected-%'
              AND id NOT GLOB 'retired-[0-9][0-9][0-9]'
            ORDER BY id
        `).all<{ id: string; permissions: string | null }>();
        const edges = Object.fromEntries(
            migratedEdges.results.map((row) => [row.id, row.permissions]),
        );
        expect(JSON.parse(edges["all-renames-at-once"] as string)).toEqual({
            models: [
                ...new Set(modelMappings.map(([, newId]) => newId)),
                "owner/community-model",
            ],
            account: ["profile"],
        });
        expect(JSON.parse(edges["old-and-new"] as string)).toEqual({
            models: [
                "unknown-model",
                firstCanonical,
                "owner/community-model",
                "owner/another-model",
            ],
            account: ["profile"],
        });
        for (const id of [
            "retired-elsewhere",
            "missing-models",
            "non-array",
            "invalid-json",
            "unrestricted",
        ]) {
            expect(edges[id]).toBe(edgeRows.get(id));
        }

        const affectedAfter = await env.DB.prepare(countRetiredSql).first<{
            count: number;
        }>();
        expect(affectedAfter?.count).toBe(0);

        const changedUnaffectedKeys = await env.DB.prepare(`
            SELECT count(*) AS count
            FROM canonical_rename_apikey
            WHERE id LIKE 'unaffected-%'
              AND permissions != json_object(
                    'models', json_array('unknown-model', 'owner/community-model'),
                    'role', 'keep'
              )
        `).first<{ count: number }>();
        expect(changedUnaffectedKeys?.count).toBe(0);

        await env.DB.prepare(`
            CREATE TABLE canonical_rename_snapshot AS
            SELECT id, permissions FROM canonical_rename_apikey
        `).run();
        await runMigrationForTest();
        const changedOnSecondRun = await env.DB.prepare(`
            SELECT count(*) AS count
            FROM canonical_rename_apikey AS current
            JOIN canonical_rename_snapshot AS snapshot USING (id)
            WHERE current.permissions IS NOT snapshot.permissions
        `).first<{ count: number }>();
        expect(changedOnSecondRun?.count).toBe(0);

        // Old Enter may finish a write after the migration but before its
        // deployment. The post-deploy pass must repair that row too.
        const [oldId, newId] = modelMappings[0];
        await env.DB.prepare(
            "INSERT INTO canonical_rename_apikey VALUES (?, ?)",
        )
            .bind(
                "late-old-writer",
                JSON.stringify({
                    models: [oldId, newId, "owner/community-model"],
                    account: ["profile"],
                }),
            )
            .run();
        await runMigrationForTest();
        const lateWriter = await env.DB.prepare(
            "SELECT permissions FROM canonical_rename_apikey WHERE id = ?",
        )
            .bind("late-old-writer")
            .first<{ permissions: string }>();
        expect(JSON.parse(lateWriter?.permissions ?? "null")).toEqual({
            models: [newId, "owner/community-model"],
            account: ["profile"],
        });
    });
});
