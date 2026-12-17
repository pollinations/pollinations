import { extname } from "node:path";

// File types AI Search indexes as they are. Any other text file (.mjs, .jsonc,
// Tinybird .pipe, Dockerfile, ...) is stored under a ".repo.txt" suffix, which
// search results strip again.
const EXTENSIONS = new Set(
    ".txt .rst .log .ini .conf .properties .toml .md .mdx .tex .sh .bat .ps1 .json .xml .sql .yaml .yml .css .js .ts .tsx .php .py .rb .java .c .cpp .h .hpp .go .rs .swift .dart .tf".split(
        " ",
    ),
);
const SUFFIX = ".repo.txt";

export const keyForPath = (path) =>
    EXTENSIONS.has(extname(path)) ? path : `${path}${SUFFIX}`;

export const pathForKey = (key) =>
    key.endsWith(SUFFIX) ? key.slice(0, -SUFFIX.length) : key;

// Issues and merged PRs are indexed under pseudo paths no checked-out file uses.
export const GITHUB_ITEM = /^(issues|pulls)\/(\d+)\.md$/;
