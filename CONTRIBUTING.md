# Contributing to pollinations.ai

You can contribute code, documentation, bug reports, or apps. Start with an issue that interests you.

## How to Contribute

The repository contains several projects. To get started:

### 1. Explore Projects and Issues

Read the [README](README.md) for an overview of the projects, then browse the [issues](https://github.com/pollinations/pollinations/issues).

[Community quests](https://enter.pollinations.ai/quests) are open to multiple solutions; you do not need to claim the issue or wait for assignment before starting. Link your PR with `Fixes #N`. Maintainers compare completed approaches, and the author of the selected merged PR can claim the stated amount.

If a quest asks for an app, submit it with the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml) and enter the quest number in its Quest field. After the catalog PR merges, you can claim what you earned.

### 2. Understand the Issue and Build an MVP

Read the issue and the relevant code before making changes. Build the smallest solution that meets the requirements.

If you use a coding agent for a quest, ask it to read the [Ponytail skill](.agents/skills/ponytail/SKILL.md). It encourages reusing existing code and keeping the solution small while preserving required tests and safety checks.

### 3. Documentation Contributions

Help readers understand and use Pollinations. You can contribute by:

- Improving existing documentation to be clearer and more comprehensive.
- Writing new guides or tutorials that explain complex concepts or workflows.
- Providing practical examples of how to use different features of pollinations.ai.
- Creating explanations for the underlying data science and ML principles.

### 4. Build Apps with pollinations.ai

Want to build something cool? Browse the [community apps](https://pollinations.ai/apps) or [submit your own](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml).

Build your app using the Pollinations APIs in your own repository or host it at a public URL. Apps can include:

- Creative tools (meme generators, art tools)
- Productivity apps (thumbnail creators, content generators)
- Fun projects (games, quizzes)
- Developer tools (API playgrounds, dashboards)

When your app is ready, submit it with the [app submission form](https://github.com/pollinations/pollinations/issues/new?template=app-submission.yml). Include a public app URL, a public repository, or both, along with a screenshot and the required Pollinations credit. The form lists the current requirements.

Submissions go through automated pre-review and maintainer review. After approval, the publication workflow opens the catalog PR; you do not need to add your app to this repository or open a catalog PR yourself.

### 5. Code Contributions

Code contributions include:

- **Bug Fixes:** Fixing behavior that does not work as intended.
- **Feature Enhancements:** Adding or improving features.
- **Code Optimization:** Making code faster, simpler, or easier to maintain.
- **New Functionalities:** Building support for new use cases.

### A Short Hands-on for a Quick Contribution Flow

1. Submit at least one meaningful pull request that gets merged into the repository.
2. Ensure the pull request follows the project's contribution guidelines.
3. The contribution can be related to bug fixes, feature additions, or documentation improvements.

Once your pull request is merged, you will automatically be issued the badge!

## Getting Started

1.  **Fork the Repository**: Click on the "Fork" button at the top right of the repository page to create your own copy of the project under your GitHub account.

2.  **Clone Your Fork**: Clone your forked repository to your local machine. Replace `your-username` with your GitHub username.

    ```bash
    git clone https://github.com/your-username/pollinations.git
    ```

3.  **Create a Branch for Your Work**: Create a new branch for your specific contribution. It's good practice to name your branch related to the issue you're addressing (e.g., `fix/bug-description` or `feat/new-feature-name`).

    ```bash
    git checkout -b my-feature-branch
    ```

4.  **Make Your Changes**: Implement your changes, focusing on the MVP for the chosen issue.

5.  **Commit Your Changes**: Commit your changes with a clear and descriptive message.

    ```bash
    git commit -m "feat: Implement new feature for issue #XYZ"
    ```

    (Replace "XYZ" with the actual issue number)

6.  **Push Your Changes**: Push your local branch with your changes to your forked repository on GitHub.

    ```bash
    git push origin my-feature-branch
    ```

7.  **Create a Pull Request (PR)**: Go to the original `pollinations/pollinations` repository on GitHub. You will see an option to create a Pull Request from your recently pushed branch.
    - **Crucially:** Link your PR to the original issue it addresses (e.g., "Closes #XYZ" in your PR description).
    - Ensure your PR clearly explains the changes you've made and how they resolve the issue.

## Guidelines

Follow the Coding Style: Write your code using the same style and rules that the project already uses. This helps keep the code consistent and easy to read for everyone.

**Code Formatting**: We use [Biome](https://biomejs.dev/) for code formatting and linting. Before submitting your PR:
- Run `npx @biomejs/biome check --write <file>` to auto-format and lint a changed file (or `npm run format:changed` for all changed files)
- Our CI will automatically check formatting on changed files

Write Clear Commit Messages: When saving your changes (committing), write messages that clearly and simply explain what you did and why.

Document Your Changes Well: Add comments to your code where needed to explain how it works. If you are updating or adding documentation, make sure it is clear and accurate.

Test Your Work: If you can, write and run tests to check that your changes work correctly and do not break anything else.

### One open item at a time

- We review one open issue or PR per person at a time, oldest first. That one gets the `REVIEW` label.
- Your other items wait unlabelled. Within a day of your active one being merged or closed, the next one gets `REVIEW`, so put your best work first.
- A PR that fixes your own open issue counts together with that issue.
- Quest work is exempt.
- A PR with the `READY-TO-MERGE` label is exempt too. People with triage access add it once a PR is tested; ElliotEtag or voodoohop then reviews and merges it.
- An item that has waited more than 30 days is closed. Open it again once your earlier one is done.
- You can have at most 5 open PRs here at a time, drafts included. GitHub blocks a sixth until one is merged or closed.

Thank you for contributing.
