import { Command, Option } from "commander";
import { gen } from "../lib/api.js";
import { fail } from "../lib/output.js";

const SHELLS = ["bash", "zsh", "fish"] as const;
type Shell = (typeof SHELLS)[number];

// Model category that each `polli gen` subcommand's --model draws from.
const MODEL_TYPES: Record<string, string> = {
    text: "text",
    chat: "text",
    image: "image",
    audio: "audio",
    "audio-isolate": "audio",
    "audio-stems": "audio",
    "audio-voice-change": "audio",
    transcribe: "audio",
    video: "video",
    "3d": "3d",
    embeddings: "embedding",
    decide: "decision",
};

const INSTALL = `
Install:
  bash  echo 'source <(polli completion bash)' >> ~/.bashrc
  zsh   echo 'source <(polli completion zsh)' >> ~/.zshrc
  fish  polli completion fish > ~/.config/fish/completions/polli.fish

Model names for --model are fetched live; restrict them with
\`polli completion --models <type>\`.
`;

interface Node {
    path: string;
    subs: string[];
    opts: string[];
    modelType?: string;
}

function walk(cmd: Command, path: string[], inherited: string[]): Node[] {
    const own = cmd.options.filter((o) => !o.hidden && o.long);
    const opts = [...inherited, ...own.map((o) => o.long as string)];
    const subs = cmd.createHelp().visibleCommands(cmd);
    const here: Node = {
        path: path.join(" "),
        subs: subs.map((c) => c.name()),
        opts: [...opts, "--help"],
        modelType: own.some((o) => o.long === "--model")
            ? MODEL_TYPES[path[path.length - 1]]
            : undefined,
    };
    return [
        here,
        ...subs.flatMap((c) =>
            walk(
                c,
                [...path, c.name()],
                path.length ? inherited : own.map((o) => o.long as string),
            ),
        ),
    ];
}

function table(name: string, nodes: Node[], pick: (n: Node) => string[]) {
    const cases = nodes
        .map((n) => ({ n, words: pick(n) }))
        .filter(({ n, words }) => words.length || n.path === "")
        .map(
            ({ n, words }) =>
                `        "${n.path}") echo "${words.join(" ")}";;`,
        );
    return `${name}() {\n    case "$1" in\n${cases.join("\n")}\n    esac\n}`;
}

function fishTable(name: string, nodes: Node[], pick: (n: Node) => string[]) {
    const cases = nodes
        .map((n) => ({ n, words: pick(n) }))
        .filter(({ n, words }) => words.length || n.path === "")
        .map(
            ({ n, words }) =>
                `        case "${n.path}"\n            echo "${words.join(" ")}"`,
        );
    return `function ${name}\n    switch "$argv[1]"\n${cases.join("\n")}\n    end\nend`;
}

const modelType = (n: Node) => (n.modelType ? [n.modelType] : []);

function posix(shell: "bash" | "zsh", nodes: Node[]) {
    const tables = [
        table("_polli_subs", nodes, (n) => n.subs),
        table("_polli_opts", nodes, (n) => n.opts),
        table("_polli_model_type", nodes, modelType),
    ].join("\n");
    if (shell === "bash")
        return `# polli bash completion
${tables}
_polli() {
    local cur="\${COMP_WORDS[COMP_CWORD]}" prev="\${COMP_WORDS[COMP_CWORD-1]}" cmd="" w i
    for ((i = 1; i < COMP_CWORD; i++)); do
        w="\${COMP_WORDS[i]}"
        [[ " $(_polli_subs "$cmd") " == *" $w "* ]] && cmd="\${cmd:+$cmd }$w"
    done
    if [[ $prev == --model ]]; then
        COMPREPLY=($(compgen -W "$(polli completion --models "$(_polli_model_type "$cmd")" 2>/dev/null)" -- "$cur"))
    elif [[ $cur == -* ]]; then
        COMPREPLY=($(compgen -W "$(_polli_opts "$cmd")" -- "$cur"))
    else
        COMPREPLY=($(compgen -W "$(_polli_subs "$cmd")" -- "$cur"))
    fi
}
complete -F _polli polli
`;
    return `#compdef polli
${tables}
_polli() {
    local cmd="" w
    for w in \${words[2,CURRENT-1]}; do
        [[ " $(_polli_subs "$cmd") " == *" $w "* ]] && cmd="\${cmd:+$cmd }$w"
    done
    if [[ \${words[CURRENT-1]} == --model ]]; then
        compadd -- \${(f)"$(polli completion --models "$(_polli_model_type "$cmd")" 2>/dev/null)"}
    elif [[ $PREFIX == -* ]]; then
        compadd -- \${=$(_polli_opts "$cmd")}
    else
        compadd -- \${=$(_polli_subs "$cmd")}
    fi
}
compdef _polli polli
`;
}

function fish(nodes: Node[]) {
    return `# polli fish completion
${fishTable("__polli_subs", nodes, (n) => n.subs)}
${fishTable("__polli_opts", nodes, (n) => n.opts)}
${fishTable("__polli_model_type", nodes, modelType)}
function __polli_complete
    set -l all (commandline -opc)
    set -l cur (commandline -ct)
    set -l cmd
    for w in $all[2..-1]
        if contains -- $w (string split ' ' (__polli_subs "$cmd"))
            set cmd $cmd $w
        end
    end
    if test "$all[-1]" = --model
        polli completion --models (__polli_model_type "$cmd") 2>/dev/null
    else if string match -q -- '-*' $cur
        string split ' ' (__polli_opts "$cmd")
    else
        string split ' ' (__polli_subs "$cmd")
    end
end
complete -c polli -f -a '(__polli_complete)'
`;
}

export function completionScript(root: Command, shell: Shell) {
    const nodes = walk(root, [], []);
    return shell === "fish" ? fish(nodes) : posix(shell, nodes);
}

export const completionCommand = new Command("completion")
    .description("Print a shell completion script (bash, zsh or fish)")
    .addHelpText("after", INSTALL)
    .argument("[shell]", "Shell to generate the script for")
    .addOption(
        new Option(
            "--models [type]",
            "Print live model names, one per line",
        ).hideHelp(),
    )
    .action(async (shell: string | undefined, opts, cmd: Command) => {
        if (opts.models !== undefined) {
            try {
                const models =
                    await gen<{ name: string; category?: string }[]>("/models");
                for (const m of models)
                    if (
                        opts.models === true ||
                        !opts.models ||
                        m.category === opts.models
                    )
                        process.stdout.write(`${m.name}\n`);
            } catch (err) {
                fail("Failed to fetch models", err);
            }
            return;
        }
        if (!SHELLS.includes(shell as Shell))
            return fail(`Specify a shell: ${SHELLS.join(", ")}`);
        process.stdout.write(
            completionScript(cmd.parent as Command, shell as Shell),
        );
    });
