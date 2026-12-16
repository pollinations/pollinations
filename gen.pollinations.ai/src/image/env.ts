const imageEnv = new Map<string, string>();

export function syncImageEnv(
    env: CloudflareBindings,
    keys: readonly (keyof CloudflareBindings)[],
): void {
    for (const key of keys) {
        const value = env[key];
        if (typeof value !== "string") continue;
        imageEnv.set(key, value);
    }
}

export function getImageEnv(key: string): string | undefined {
    return imageEnv.get(key) || process.env[key];
}

/**
 * PLN_GPU_TOKEN may hold two comma-separated tokens during a rotation:
 * the first is sent to GPU workers, either is accepted from them.
 */
export function getGpuTokens(): string[] {
    return (getImageEnv("PLN_GPU_TOKEN") ?? "")
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean);
}
