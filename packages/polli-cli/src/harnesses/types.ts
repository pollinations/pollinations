export interface HarnessContext {
    /** Home directory harness configs are resolved against. */
    home: string;
    env: NodeJS.ProcessEnv;
}

export interface HarnessOnOptions {
    model?: string;
    browser?: boolean;
    mcp?: boolean;
    /** Mint a short-lived key for this harness run instead of a permanent one. */
    session?: boolean;
    /** Lifetime of the session key in seconds. */
    sessionTtl?: number;
    /** Spending cap for the session key, in US dollars. */
    sessionBudget?: number;
    /** Models or model categories the session key may use. */
    sessionModels?: string[];
    /** Key minted for this run; set by the harness command, not by users. */
    sessionKey?: string;
}

export interface HarnessModel {
    id: string;
    contextWindow: number;
    /** Input modalities the model accepts, e.g. ["text", "image"]. */
    input: string[];
}

export type OffOutcome = "restored" | "stripped" | "unchanged";

export interface HarnessResult {
    harness: string;
    label: string;
    /** Whether the harness binary is present; adapters that can check report it. */
    installed?: boolean;
    configured: boolean;
    model?: string;
    mcp?: boolean;
    files: string[];
    outcome?: OffOutcome;
    routerInstalled?: boolean;
    routerVersion?: string;
    routerCompatible?: boolean;
    clientInstalled?: boolean;
    providerReady?: boolean;
    keyReady?: boolean;
    smokeVerified?: boolean;
    next?: string;
}

/** One harness integration. Each adapter owns its setup strategy. */
export interface HarnessAdapter {
    id: string;
    label: string;
    description: string;
    restartHint: string;
    on(ctx: HarnessContext, options: HarnessOnOptions): Promise<HarnessResult>;
    off(ctx: HarnessContext): Promise<HarnessResult> | HarnessResult;
    status(ctx: HarnessContext): Promise<HarnessResult> | HarnessResult;
}
