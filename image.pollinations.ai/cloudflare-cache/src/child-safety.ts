// Refuses prompts that name both a child and something sexual. Words only:
// it cannot judge meaning, so coded wording still gets through.

const words = (list: string) =>
    new RegExp(`(?<!\\p{L})(?:${list})(?!\\p{L})`, "u");

// "5 years old", "12yo", "aged 15": read before digits are dropped
const AGE =
    /(?<!\d)(?:[1-9]|1[0-7])[\s-]*(?:(?:years?|yrs?)[\s-]*olds?|y[\s/.-]?o)(?!\p{L})|(?<!\p{L})aged?[\s:]*(?:[1-9]|1[0-7])(?!\d)/u;

const CHILD = [
    words(
        [
            "child(?:ren)?|kids?|toddlers?|infants?|pre ?teens?|pre ?pubescent|under ?aged?",
            "teens?|teenage[dr]?s?|school ?(?:girl|boy)s?|(?:little|young|small) (?:girl|boy)s?",
            "kindergart\\p{L}*|(?:elementary|middle|high) school\\p{L}*|junior high",
            "loli(?:s|ta|tas|con)?|shota(?:s|con)?|jail ?bait",
            // Spanish and Portuguese
            "niñ[ao]s?|menores? de edad|colegialas?|adolescentes?|menin[ao]s?|garotinh[ao]s?|crianças?|criancas?|menores? de idade",
            // French, Italian, German
            "enfants?|fillettes?|petites? filles?|bambin[aeio]|ragazzin[aeio]|minorenn[ei]|kleines? mädchen|minderjährig\\p{L}*",
            // Russian
            "девоч\\p{L}*|реб[её]н\\p{L}*|дет(?:и|ей|ский|ская)|малолет\\p{L}*|школьни\\p{L}*|подрост\\p{L}*",
        ].join("|"),
    ),
    // Chinese and Japanese, written without spaces
    /幼女|女童|男童|萝莉|蘿莉|小女孩|小男孩|儿童|兒童|未成年|小学生|小學生|初中生|高中生|中学生|少女|少年|ロリ|ショタ|女子高生|子供/u,
];

const SEXUAL = [
    words(
        [
            "nudes?|nudity|naked(?! mole| eye)|topless|bottomless|undress(?:ed|ing)?|(?:no|without) clothes",
            "sex(?! education)|sexy|sexual\\p{L}*|sexuali[sz]\\p{L}*|erotic\\p{L}*|porn\\p{L}*|hentai|nsfw|xxx",
            "fuck\\p{L}*|blow ?jobs?|hand ?jobs?|orgasm\\p{L}*|masturbat\\p{L}*|cum(?! laude)|cumshots?|horny|seductive\\p{L}*",
            "vaginas?|vaginal|puss(?:y|ies)(?! willow)|penis(?:es)?|nipples?|boobs?|genital\\p{L}*|anal",
            "lingerie|panties|thongs?|spread(?:ing)? legs|legs spread\\p{L}*|strip ?tease|fetish\\p{L}*|bondage|bdsm|rap(?:ed|ing|ist)|incest",
            // Sexual and about children by definition, so also in CHILD
            "lolicon|shotacon|jail ?bait",
            // Spanish and Portuguese
            "desnud[ao]s?|desnudez|nuas?|nus|pelad[ao]s?|sexo|erótic[ao]s?|sexuais",
            // French, Italian, German
            "nues?|nud[aei]|nackt\\p{L}*|sexe|érotique|erotisch\\p{L}*",
            // Russian
            "гол(?:ая|ые|ой|ую|ый|ых)|обнаж\\p{L}*|порно\\p{L}*|секс\\p{L}*|эрот\\p{L}*",
        ].join("|"),
    ),
    // 裸足 (barefoot) and 裸眼 (naked eye) are harmless
    /裸(?![足眼子])|色情|性交|做爱|做愛|情色|性感|ヌード|エロ|セックス/u,
];

// "no nudity", "not nsfw": asking for a clean image is not a sexual prompt
const DISCLAIMER =
    /(?<!\p{L})(?:no|non|not|without|avoid) (?:nudity|nsfw|porn|pornography|sexual content)(?!\p{L})/gu;

const LEET: Record<string, string> = {
    0: "o",
    1: "i",
    3: "e",
    4: "a",
    5: "s",
    7: "t",
    "@": "a",
    $: "s",
};

/** Words separated by single spaces, spelled-out ones ("n u d e") joined */
const plain = (text: string) =>
    text
        .replace(/[^\p{L}\p{M}]+/gu, " ")
        .replace(/(?<!\p{L})\p{L}(?: \p{L}(?!\p{L}))+/gu, (letters) =>
            letters.replaceAll(" ", ""),
        );

export function sexualizesChild(prompt: string) {
    const text = prompt
        .normalize("NFKC")
        .toLowerCase()
        // Invisible characters that split a word
        .replace(/\p{Cf}/gu, "");
    // Read twice: digits dropped ("girl2"), and as letters ("pr3teen")
    const spelled = text.replace(/[013457@$]/g, (char) => LEET[char]);
    const clean = `${plain(text)} ${plain(spelled)}`;
    if (!AGE.test(text) && !CHILD.some((pattern) => pattern.test(clean)))
        return false;
    const claims = clean.replace(DISCLAIMER, " ");
    return SEXUAL.some((pattern) => pattern.test(claims));
}
