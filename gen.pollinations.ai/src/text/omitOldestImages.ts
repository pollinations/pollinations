type Part = Record<string, unknown>;

/** Rewrites image parts in items, their content and their tool results. */
function mapImages(
    value: unknown,
    imageType: string,
    replace: (image: Part) => Part,
): unknown {
    if (Array.isArray(value))
        return value.map((item) => mapImages(item, imageType, replace));
    if (!value || typeof value !== "object") return value;
    const part = value as Part;
    if (part.type === imageType) return replace(part);
    const mapped = { ...part };
    for (const key of ["content", "output"]) {
        if (key in part) mapped[key] = mapImages(part[key], imageType, replace);
    }
    return mapped;
}

function countImages(items: unknown[], imageType: string): number {
    let count = 0;
    mapImages(items, imageType, (image) => {
        count++;
        return image;
    });
    return count;
}

/**
 * Replaces the oldest images, including screenshots inside tool results, with
 * a short note once the conversation holds more than the model accepts.
 * Coding agents resend every image they have read, so otherwise every later
 * request fails, their own compaction included.
 *
 * Images go in blocks of a fifth of the limit, at most 10: each cut changes
 * the prompt's start and so misses the provider's prompt cache, and a block
 * keeps the cut in place for the next few images.
 *
 * Items from `newestFrom` on are the new turn. Its images are dropped only
 * with `trimNewest`, and then no more of them than the limit requires.
 */
export function omitOldestImages<T>(
    items: T[],
    maxImages: number,
    options: {
        image: string;
        text: string;
        newestFrom: number;
        trimNewest?: boolean;
    },
): T[] {
    const excess = countImages(items, options.image) - maxImages;
    if (excess <= 0) return items;
    const block = Math.min(10, Math.ceil(maxImages / 5));
    const old = countImages(items.slice(0, options.newestFrom), options.image);
    const omitted = Math.max(
        Math.min(Math.ceil(excess / block) * block, old),
        options.trimNewest ? excess : 0,
    );
    let seen = 0;
    return mapImages(items, options.image, (image) => {
        if (seen++ >= omitted) return image;
        const { cache_control, prompt_cache_breakpoint } = image;
        return {
            type: options.text,
            text: `[image omitted: over the ${maxImages}-image limit]`,
            ...(cache_control != null && { cache_control }),
            ...(prompt_cache_breakpoint != null && { prompt_cache_breakpoint }),
        };
    }) as T[];
}
