// Markup starts with a letter, "!", "?" or "/letter", as in Europe PMC's
// abstractToText; any other "<" is prose ("p<0.05 ... p>0.01" in a DataCite
// description). Quoted attribute values may contain ">" or "<". A tag never
// contains an unquoted "<", so a body of unclosed markers is scanned once
// instead of once per marker.
const TAG = /<(?:[A-Za-z!?]|\/[A-Za-z])(?:"[^"]*"|'[^']*'|[^<>"'])*>/g;

/** Replace each markup tag in depositor-supplied text with a space. */
export function stripMarkupTags(input) {
    return String(input).replace(TAG, " ");
}
