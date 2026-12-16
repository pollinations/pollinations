const TEXT_DATA_URL_PREFIX = "data:text/plain;charset=utf-8,";

/** Build a UTF-8 text download URL without throwing on unpaired UTF-16 surrogates. */
export function textDownloadHref(text: string): string {
    let wellFormed = "";
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                wellFormed += text[index] + text[index + 1];
                index++;
            } else {
                wellFormed += "\uFFFD";
            }
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            wellFormed += "\uFFFD";
        } else {
            wellFormed += text[index];
        }
    }
    return `${TEXT_DATA_URL_PREFIX}${encodeURIComponent(wellFormed)}`;
}
