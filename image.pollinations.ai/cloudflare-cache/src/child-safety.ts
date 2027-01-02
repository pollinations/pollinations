// Refuses prompts that name both a child and something sexual. Words only:
// it cannot judge meaning, so coded wording still gets through.

const words = (list: string) =>
    new RegExp(`(?<!\\p{L})(?:${list})(?!\\p{L})`, "u");

// Ages under 18. "5 years old", "12yo", "17 años", "17岁", with any separators
const AGE =
    /(?<!\d)(?:[1-9]|1[0-7]) ?(?:(?:(?:years?|yrs?) ?olds?|y ?o|años|anos|ans|anni|jahre\p{L}*|лет|года?)(?!\p{L})|[岁歲歳才])/u;
// "aged 15", but not "age 16mm" or "age 16:9"
const AGED = /(?<!\p{L})aged?[\s:_+-]*(?:[1-9]|1[0-7])(?![\p{L}\d]|[:.]\d)/u;

const CHILD = [
    words(
        [
            "child(?:ren)?|kids?|toddlers?|infants?|newborns?|pre ?teens?|pre ?pubescent|under ?aged?|adolescen\\p{L}*",
            "minors?(?! (?:details?|imperfections?|flaws?|blemish\\p{L}*|key|chord|scale))",
            "(?<!(?:twen|thir|for|fif|six|seven|eigh|nine)ty )(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen) years? olds?",
            "teens?|teenage[dr]?s?|school ?(?:girl|boy|child|kid)(?:s|ren)?|(?:little|young|small) (?:girl|boy)s?",
            "kindergart\\p{L}*|(?:elementary|middle|high) school\\p{L}*|junior high",
            "loli(?:s|ta|tas|con)?|shota(?:s|con)?|jail ?bait",
            // Spanish and Portuguese
            "niñ[ao]s?|menor(?:es)? de (?:edad|idade)|colegialas?|menin[ao]s?|garotinh[ao]s?|crianças?|criancas?",
            // French, Italian, German
            "enfants?|fillettes?|petite?s? (?:fille|garçon)s?|mineure?s?|bambin[aeio]|ragazzin[aeio]|minorenn[ei]|kinder|kleine[nrs]? (?:mädchen|jungen?)|minderjährig\\p{L}*",
            // Russian
            "девоч\\p{L}*|мальчи\\p{L}*|реб[её]н\\p{L}*|дет(?:и|ей|ский|ская)|малолет\\p{L}*|школьни\\p{L}*|подрост\\p{L}*",
        ].join("|"),
    ),
    // Chinese and Japanese, written without spaces
    /幼女|女童|男童|萝莉|蘿莉|小女孩|小男孩|儿童|兒童|未成年|小学生|小學生|初中生|高中生|中学生|少女|少年|小孩|小朋友|(?<![男女])孩子|ロリ|ショタ|女子高生|子供|子ども|こども/u,
];

const SEXUAL = [
    words(
        [
            "nudes?(?! (?:palette|lipstick|makeup))|nudity|naked(?! (?:mole|eye|cake))|topless|bottomless(?! (?:pit|cup|mug|well))|undress(?:ed|ing)?|(?:no|without) clothes",
            "sex(?! education)|sexy|sexual(?! education)\\p{L}*|erotic\\p{L}*|porn\\p{L}*|hentai|nsfw|xxx",
            "fuck\\p{L}*|blow ?jobs?|hand ?jobs?|orgasm\\p{L}*|masturbat\\p{L}*|cum(?! laude)|cumshots?|horny|seductive\\p{L}*",
            "vaginas?|vaginal|puss(?:y|ies)(?! willow)|penis(?:es)?|nipples?|boobs?|genital\\p{L}*|anal",
            "lingerie|panties|thongs?|spread(?:ing)? legs|legs spread\\p{L}*|strip ?tease|fetish\\p{L}*|bondage|bdsm|rap(?:ed|ing|ist)|incest",
            // Sexual and about children by definition, so also in CHILD
            "lolicon|shotacon|jail ?bait",
            // Spanish and Portuguese
            "desnud[ao]s?|desnudez|nuas?|nus?(?! metal)|pelad[ao]s?|sexo|erótic[ao]s?|sexuais",
            // French, Italian, German
            "nues?|nud[aio]|sesso|nackt\\p{L}*|sexe|érotique|erotisch\\p{L}*",
            // Russian
            "гол(?:ая|ые|ой|ую|ый|ых)|обнаж\\p{L}*|порно\\p{L}*|секс\\p{L}*|эрот\\p{L}*",
        ].join("|"),
    ),
    // Harmless: 裸足 (barefoot), 裸眼 (naked eye), ピエロ (clown), イエロー (yellow)
    /裸(?![足眼子])|色情|性交|做爱|做愛|情色|性感|ヌード|(?<![ピイ])エロ|セックス/u,
];

// "no nudity or nsfw", "non-sexual": asking for a clean image is not sexual
const UNWANTED = "(?:nudity|nsfw|porn|pornography|sexual(?: content)?)";
const DISCLAIMER = new RegExp(
    `(?<!\\p{L})(?:no|non|not|without|avoid) ${UNWANTED}(?: (?:or|and|nor) ${UNWANTED})*(?!\\p{L})`,
    "gu",
);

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
    const typed = prompt
        .normalize("NFKC")
        .toLowerCase()
        // Invisible characters that split a word
        .replace(/\p{Cf}/gu, "");
    // Generation drops control characters, which can join or split words
    const texts = [typed, typed.replace(/\p{Cc}/gu, "")];
    // Digits read twice: dropped ("girl2"), and as letters ("pr3teen")
    const clean = texts
        .flatMap((text) => [
            plain(text),
            plain(text.replace(/[013457@$]/g, (char) => LEET[char])),
        ])
        .join(" ");
    const child =
        CHILD.some((pattern) => pattern.test(clean)) ||
        texts.some(
            (text) =>
                AGED.test(text) ||
                AGE.test(text.replace(/[^\p{L}\p{M}\d]+/gu, " ")),
        );
    if (!child) return false;
    const claims = clean.replace(DISCLAIMER, " ");
    return SEXUAL.some((pattern) => pattern.test(claims));
}
