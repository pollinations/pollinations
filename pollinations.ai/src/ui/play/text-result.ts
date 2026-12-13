export function textResult(text: string) {
    return {
        type: "text" as const,
        text,
        url: URL.createObjectURL(
            new Blob([text], { type: "text/plain;charset=utf-8" }),
        ),
        filename: "pollinations-playground.txt",
    };
}
