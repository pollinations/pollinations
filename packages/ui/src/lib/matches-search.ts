/**
 * Whether every word of the query appears in the fields, in any order and
 * ignoring case. An empty query matches everything.
 */
export function matchesSearch(
    query: string,
    fields: readonly (string | null | undefined)[],
): boolean {
    const text = fields.filter(Boolean).join("\n").toLowerCase();
    return query
        .toLowerCase()
        .split(/\s+/)
        .every((word) => text.includes(word));
}
