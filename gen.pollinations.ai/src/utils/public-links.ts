// Public Pollinations issue and pull request links carry no personal data,
// but Bedrock's privacy scan replaces every URL with {URL}. Hide these links
// behind inert tokens while the guardrail scans, then put them back in its
// output. Queries and other URL forms stay visible to the scan.
const PUBLIC_LINK =
    /(?<![A-Za-z0-9._/-])https:\/\/github\.com\/pollinations\/pollinations\/(?:issues|pull)\/\d+(?:#[A-Za-z0-9_-]+)?(?![A-Za-z0-9_/?#&=%])/g;

const MASK_START = "\uE000";
const MASK_END = "\uE001";
const MASK_PATTERN = /\uE000(\d+)\uE001/g;

export function maskPublicLinks(text: string) {
    // Never let text that already contains mask delimiters be unmasked.
    if (text.includes(MASK_START) || text.includes(MASK_END))
        return { text, restore: (value: string) => value };
    const links: string[] = [];
    const masked = text.replace(PUBLIC_LINK, (link) => {
        links.push(link);
        return `${MASK_START}${links.length - 1}${MASK_END}`;
    });
    return {
        text: masked,
        restore: (value: string) =>
            links.length === 0
                ? value
                : value.replace(
                      MASK_PATTERN,
                      (mask, index) => links[Number(index)] ?? mask,
                  ),
    };
}
