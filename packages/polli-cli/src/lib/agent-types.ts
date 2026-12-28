import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type * as tsTypes from "typescript";

export type AgentTypeCheckResult = {
    file: string;
    ok: boolean;
    diagnostics: string[];
};

// Loaded lazily through createRequire: in the built CLI bundle,
/// `import ts from "typescript"` becomes a dynamic require that ESM
// cannot execute. createRequire works in both vitest and dist.
let cachedTs: typeof tsTypes | undefined;
function loadTypescript(): typeof tsTypes {
    if (!cachedTs) {
        cachedTs = createRequire(import.meta.url)("typescript");
    }
    return cachedTs;
}

const ts = loadTypescript();

const here = dirname(fileURLToPath(import.meta.url));
// src/lib/agent-types.ts (dev, via vitest) is two levels below the package
// root; the built dist/index.js is one level below it. The published types
// sit at the package root in both layouts.
function findPackageRoot(): string {
    for (const candidate of [resolve(here, "..", ".."), resolve(here, "..")]) {
        if (existsSync(resolve(candidate, "agent.d.ts"))) return candidate;
    }
    return resolve(here, "..", "..");
}
const packageRoot = findPackageRoot();
const agentTypesPath = resolve(packageRoot, "agent.d.ts");

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
    const message = ts.flattenDiagnosticMessageText(
        diagnostic.messageText,
        "\n",
    );
    if (!diagnostic.file || diagnostic.start === undefined) return message;
    const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(
        diagnostic.start,
    );
    return `${diagnostic.file.fileName}(${line + 1},${character + 1}): ${message}`;
}

/**
 * Type-check one agent file against the published
 * `@pollinations/cli/agent` types, in-process. No `npx`, no subprocess, so
 * it cannot hang on Windows the way the first attempt did; the CLI's own
 * `typescript` dependency does the checking. The agent's `ai` imports
 * resolve to this package's pinned copy, exactly as at deploy time.
 */
export function checkAgentTypes(file: string): AgentTypeCheckResult {
    const target = resolve(file);
    if (!existsSync(target)) {
        return {
            file: target,
            ok: false,
            diagnostics: [`File not found: ${target}`],
        };
    }
    if (!existsSync(agentTypesPath)) {
        return {
            file: target,
            ok: false,
            diagnostics: [
                `Published types not found at ${agentTypesPath} (is this a complete @pollinations/cli install?)`,
            ],
        };
    }

    const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        esModuleInterop: true,
        forceConsistentCasingInFileNames: true,
        types: [],
        typeRoots: [],
        // The agent resolves `ai` to this package's pinned copy.
        paths: {
            ai: [resolve(packageRoot, "node_modules", "ai")],
            "@pollinations/cli/agent": [agentTypesPath],
        },
        baseUrl: packageRoot,
    };

    const host = ts.createCompilerHost(options);
    const resolveModule = (
        moduleName: string,
        containingFile: string,
    ): ts.ResolvedModule | undefined => {
        if (moduleName === "@pollinations/cli/agent") {
            return { resolvedFileName: agentTypesPath, extension: ".ts" };
        }
        if (moduleName === "ai") {
            const require = createRequire(import.meta.url);
            const entry = require.resolve("ai/package.json");
            const pkg = JSON.parse(readFileSync(entry, "utf8")) as {
                types?: string;
                main?: string;
            };
            const typesEntry = resolve(
                dirname(entry),
                pkg.types ?? pkg.main ?? "index.d.ts",
            );
            return { resolvedFileName: typesEntry, extension: ".ts" };
        }
        const resolved = ts.resolveModuleName(
            moduleName,
            containingFile,
            options,
            host,
        ).resolvedModule;
        return resolved
            ? {
                  resolvedFileName: resolved.resolvedFileName,
                  extension: resolved.extension,
                  isExternalLibraryImport: resolved.isExternalLibraryImport,
              }
            : undefined;
    };
    const originalResolve = host.resolveModuleNames?.bind(host);
    host.resolveModuleNames = (
        moduleNames: string[],
        containingFile: string,
        ...rest: Parameters<NonNullable<typeof originalResolve>>
    ) =>
        moduleNames.map((name) => {
            const mapped = resolveModule(name, containingFile);
            if (mapped) return mapped;
            return originalResolve
                ? originalResolve([name], containingFile, ...rest)[0]
                : undefined;
        }) as ReturnType<NonNullable<typeof originalResolve>>;

    const program = ts.createProgram([target], options, host);
    const diagnostics = [
        ...program.getSyntacticDiagnostics(),
        ...program.getSemanticDiagnostics(),
    ]
        .filter(
            (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
        )
        .map(formatDiagnostic);

    // Only report problems in the agent file itself; errors inside the
    // published types would be a CLI bug, and skipLibCheck covers the rest.
    const own = diagnostics.filter((line) => !line.startsWith(agentTypesPath));
    return { file: target, ok: own.length === 0, diagnostics: own };
}
