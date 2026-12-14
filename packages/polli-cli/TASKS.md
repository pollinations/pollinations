# Polli quick tasks

## Connect OpenCode

Install [OpenCode](https://opencode.ai/docs/) if it is not installed yet. Then run:

```bash
npx @pollinations/cli@latest harness opencode on
npx @pollinations/cli@latest harness opencode status
opencode run --model pollinations/openai/gpt-5.4-nano "Reply with POLLI_OK"
```

`on` opens Pollinations device authorization if needed and creates a dedicated key for OpenCode. The final command should print `POLLI_OK`; that reply is the first verified result through the OpenCode connection. If the reply does not appear, check the `status` output and your [balance](https://enter.pollinations.ai/pollen). See the [full harness guide](https://gen.pollinations.ai/docs/llm.txt?section=coding-harnesses) for configuration details and removal.

## Generate an image from the terminal

Run these commands in a scratch directory so you don't overwrite an existing image. Complete sign-in before running generation.

```bash
npx @pollinations/cli@latest auth login
npx @pollinations/cli@latest --json gen image "a red fox in a meadow"
```

Read `path` from the JSON result and check that the file exists and is nonempty. Open that file to inspect the result. The CLI picks the extension from the response format (`image.jpg` for the default model), so don't assume the file is PNG. These commands work in PowerShell as well as Bash. If generation returns 402, check your [balance](https://enter.pollinations.ai/pollen), [Quests](https://enter.pollinations.ai/quests), or [top-up](https://enter.pollinations.ai/pollen#buy-pollen).
