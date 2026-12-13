// Markup starts with a letter, "!", "?" or "/letter", as in Europe PMC's
// abstractToText; any other "<" is prose ("p<0.05 ... p>0.01" in a DataCite
// description). A tag never contains "<", so a body of unclosed markers is
// scanned once instead of once per marker.
const TAG = /<(?:[A-Za-z!?]|\/[A-Za-z])[^<>]*>/g;

// A subscript belongs to the word before it: "CO<jats:sub>2</jats:sub>" is CO2.
// Depositors often omit the space before the next word or number, so keep one there.
const SUB_OPEN = /^<(?:[a-z]+:)?sub>$/i;
const SUB_CLOSE = /^<\/(?:[a-z]+:)?sub>$/i;
const NEXT_WORD = /^(?:[A-Z]?[a-z]{2}|\d)/;

/** Replace each markup tag in depositor-supplied text with a space, except around subscripts. */
export function stripMarkupTags(input) {
    // One pass, so removing a tag can't turn "T<T<sub>c</sub> ... x>3" into a tag.
    return String(input).replace(TAG, (tag, offset, text) => {
        if (SUB_OPEN.test(tag)) return "";
        if (!SUB_CLOSE.test(tag)) return " ";
        const end = offset + tag.length;
        return NEXT_WORD.test(text.slice(end, end + 3)) ? " " : "";
    });
}
