// Markup starts with a letter, "!", "?" or "/letter", as in Europe PMC's
// abstractToText; any other "<" is prose ("p<0.05 ... p>0.01" in a DataCite
// description). A tag never contains "<", so a body of unclosed markers is
// scanned once instead of once per marker.
const TAG = /<(?:[A-Za-z!?]|\/[A-Za-z])[^<>]*>/;

// The count in a formula, "CO<jats:sub>2</jats:sub>", belongs to the letter
// before it. Not when a word or number follows directly ("CO<sub>2</sub>flux").
const COUNT =
    /(?<=[A-Za-z)\]])<((?:[a-z]+:)?sub)>(\d{1,3})<\/\1>(?![A-Z]?[a-z]{2}|\d)/;

// One pass, so a joined count can't make "T<Tc ... CO2 ... x>3" look like a tag.
const MARKUP = new RegExp(`${COUNT.source}|${TAG.source}`, "g");

/** Replace each markup tag in depositor-supplied text with a space; keep formulas together. */
export function stripMarkupTags(input) {
    return String(input).replace(MARKUP, (_, _name, count) => count ?? " ");
}
