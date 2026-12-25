# Contributing

Thanks for looking. Brownie is beta (0.0.x) and changes quickly, so a short conversation before a large change saves everyone time.

## Where things go

- **Questions and setup help:** [Discussions → Q&A](https://github.com/runbrownie/brownie/discussions/categories/q-a).
- **Ideas and feature requests:** [Discussions → Ideas](https://github.com/runbrownie/brownie/discussions/categories/ideas).
- **Your team** (profiles, kits, a session worth sharing): [Discussions → Show and tell](https://github.com/runbrownie/brownie/discussions/categories/show-and-tell).
- **Bugs:** [issues](https://github.com/runbrownie/brownie/issues), with steps to reproduce, what you expected and what happened, and your runtime (Docker or local) and harness (Claude Code or Codex).

## First contributions

Issues labelled [`good first issue`](https://github.com/runbrownie/brownie/labels/good%20first%20issue) are small and self-contained. Comment on one before you start, so two people don't pick the same thing.

For anything larger than a bug fix, open a discussion or an issue first and describe the change. The project keeps its surface small on purpose, so some good ideas will still be a "not now".

## Development

Set up the app as in the [Quickstart](README.md#quickstart), including the drive: run `pnpm drive-issuer-key > .drive-issuer.pub` before `docker compose -f docker-compose.dev.yml up -d`, and start the server after the drive is up (it refuses to boot otherwise). Then:

- `pnpm dev`: the server on :3000 and Vite on :5173 (open :5173).
- `pnpm test:fast`: the tests related to your changes. Server tests need the compose Postgres.
- `pnpm typecheck` and `pnpm lint`.
- `pnpm db:generate` after a schema change.
- `pnpm shots <capture file>`: screenshots of any screen in light and dark ([docs/shots.md](docs/shots.md)).

`apps/server/scripts/smoke-*.ts` (except `smoke-harness.ts`), `apps/server/scripts/shots/run.ts` (`pnpm shots`), `scripts/shell-compat.sh` and the shell e2e start the server, so they need the drive running too.

The full reference for configuration and runtimes is in [docs/self-hosting.md](docs/self-hosting.md).

## Conventions

[AGENTS.md](AGENTS.md) is the guide for anyone working in this repo, human or agent. It covers the pre-release rule (no backward compatibility, no data migration), the testing standards and the pull request format. In short:

- **Pull request titles** are conventional commits: `type(scope): what changed`, with types `feat`, `fix`, `refactor` and `chore`.
- **Descriptions** follow the [template](.github/pull_request_template.md): What, Why, Approach, Changes.
- **A bug fix ships with a test** that fails without the fix.
- **Copy** in the app, CLI and docs is plain and short: sentence case, no exclamation marks, no emoji.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
