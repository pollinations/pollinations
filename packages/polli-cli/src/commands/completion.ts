import { Argument, Command, type Option } from "commander";
import { gen } from "../lib/api.js";

// Each script only hands the words typed so far back to `polli completion`,
// so completions always match the installed CLI. With nothing to suggest,
// the shell falls back to file names.
const SCRIPTS = {
    // Model names contain ":" and options "="; bash splits words there, so
    // re-split the line on spaces and hand back only what readline replaces.
    bash: `_polli() {
    local line="\${COMP_LINE:0:COMP_POINT}" cur s
    local -a words
    IFS=" " read -ra words <<< "$line"
    [[ $line == *" " ]] && words+=("")
    cur="\${words[\${#words[@]}-1]}"
    COMPREPLY=()
    # Inside an unfinished quoted text: leave it alone.
    [[ $cur == *"$2" ]] || return
    # $2 is the part readline replaces, so drop only what comes before it.
    cur="\${cur%"$2"}"
    while IFS= read -r s; do
        COMPREPLY+=("\${s#"$cur"}")
    done < <(polli completion bash -- "\${words[@]:1}" 2>/dev/null)
}
complete -o default -F _polli polli
`,
    zsh: `_polli() {
    local -a found
    found=(\${(f)"$(polli completion zsh -- "\${(@)words[2,CURRENT]}" 2>/dev/null)"})
    compadd -a found || _files
}
compdef _polli polli
`,
    fish: `function __polli_complete
    set -l typed (commandline -opc)
    set -l current (commandline -ct)
    set -l found (polli completion fish -- $typed[2..-1] "$current" 2>/dev/null)
    if set -q found[1]
        printf '%s\\n' $found
    else
        __fish_complete_path "$current"
    end
end
complete -c polli -f -a '(__polli_complete)'
`,
};

// The /models category behind --model on each `polli gen` command.
const MODEL_CATEGORIES: Record<string, string> = {
    text: "text",
    chat: "text",
    decide: "decision",
    embeddings: "embedding",
    image: "image",
    video: "video",
    "3d": "3d",
    audio: "audio",
    transcribe: "audio",
    "audio-voice-change": "audio",
    "audio-isolate": "audio",
    "audio-stems": "audio",
};

async function optionValues(command: Command, option: Option, apiKey?: string) {
    if (option.long !== "--model" || command.parent?.name() !== "gen")
        return option.argChoices ?? [];
    const models = await gen<{ name: string; category: string }[]>("/models", {
        apiKey,
    });
    return models
        .filter((m) => m.category === MODEL_CATEGORIES[command.name()])
        .map((m) => m.name);
}

/** Suggestions for the last of `words`, everything typed after `polli`. */
export async function complete(root: Command, words: string[]) {
    const typed = words.slice(0, -1);
    let current = words.at(-1) ?? "";
    let command = root;
    let option: Option | undefined;
    let apiKey: string | undefined;
    const find = (flag: string) =>
        [...command.options, ...root.options].find(
            (o) => o.long === flag || o.short === flag,
        );

    for (const word of typed) {
        if (option) {
            if (option.long === "--key") apiKey = word;
            option = undefined;
            continue;
        }
        if (word.startsWith("--key=")) apiKey = word.slice(6);
        const flag = find(word);
        if (flag?.required) option = flag;
        else
            command =
                command.commands.find(
                    (c) => c.name() === word || c.aliases().includes(word),
                ) ?? command;
    }

    let prefix = "";
    const equals = current.indexOf("=");
    if (!option && current.startsWith("--") && equals > 0) {
        option = find(current.slice(0, equals));
        prefix = current.slice(0, equals + 1);
        current = current.slice(equals + 1);
    }

    const help = command.createHelp();
    const found = option
        ? await optionValues(command, option, apiKey)
        : current.startsWith("-")
          ? [
                ...help.visibleOptions(command),
                ...help.visibleOptions(root),
            ].flatMap((o) => o.long ?? [])
          : [
                ...help.visibleCommands(command).map((c) => c.name()),
                ...(command.registeredArguments[0]?.argChoices ?? []),
            ];
    return [...new Set(found)]
        .filter((value) => value.startsWith(current))
        .map((value) => prefix + value);
}

export const completionCommand = new Command("completion")
    .description("Print a tab completion script for your shell")
    .addArgument(
        new Argument("<shell>", "Your shell").choices(Object.keys(SCRIPTS)),
    )
    .argument("[words...]", "Used by the script: the words to complete")
    .addHelpText(
        "after",
        `
Install:
  bash  echo 'eval "$(polli completion bash)"' >> ~/.bashrc
  zsh   echo 'autoload -Uz compinit && compinit && eval "$(polli completion zsh)"' >> ~/.zshrc
  fish  polli completion fish > ~/.config/fish/completions/polli.fish
`,
    )
    .action(
        async (
            shell: keyof typeof SCRIPTS,
            words: string[],
            _options,
            command: Command,
        ) => {
            if (!words.length) {
                process.stdout.write(SCRIPTS[shell]);
                return;
            }
            const found = await complete(command.parent as Command, words);
            process.stdout.write(found.map((value) => `${value}\n`).join(""));
        },
    );
