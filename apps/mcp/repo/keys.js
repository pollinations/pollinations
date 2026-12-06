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
    // A supported extension is stored under its own path, except when the path
    // already ends in SUFFIX: that key belongs to the unsupported file whose
    // path is the part before it. Appending again keeps the two distinct and
    // pathForKey strips exactly one suffix.
    EXTENSIONS.has(extname(path)) && !path.endsWith(SUFFIX)
        ? path
        : `${path}${SUFFIX}`;

export const pathForKey = (key) =>
    key.endsWith(SUFFIX) ? key.slice(0, -SUFFIX.length) : key;
