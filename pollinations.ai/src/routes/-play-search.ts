/**
 * Search-param contract for /play.
 *
 * Agent drafts stay in tab storage. The URL holds other inputs so a Connect
 * round-trip restores them and a link can open a model with a prompt.
 * ?model= also accepts a model alias and opens that model's tab.
 */
export const PLAY_SEARCH_KEYS = [
    "tab",
    "task",
    "model",
    "format",
    "prompt",
    "questionType",
    "question",
    "choices",
    "levels",
    "size",
    "width",
    "height",
    "aspect",
    "duration",
    "length",
    "seed",
    "voice",
    "instructions",
    "language",
    "stems",
    "sound",
] as const;

export type PlaySearch = Partial<
    Record<(typeof PLAY_SEARCH_KEYS)[number], string>
>;

/** The router parses every search value as text. */
export const validatePlaySearch = (search: Record<string, unknown>) =>
    search as PlaySearch;
