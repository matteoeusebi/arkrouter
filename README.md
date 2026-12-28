# Arkrouter

[Italiano](README.it.md)

Arkrouter is an unofficial Orca plugin. Before you start a worker, it suggests an installed agent, a model and an effort level. It explains the choice using your remaining quota, routing rules and recent results for similar tasks. We have not tested whether these choices work better than yours.

## Install from a folder

1. Install Orca with its CLI, Node.js 22.15 or newer, and Claude Code, Codex or both. Sign in to your agent. Check that `orca agent installed` lists it. On Linux use `orca-ide` in place of `orca`.
2. From the plugin folder run `orca plugin install .`. Read the access request, then run the approval command Orca prints if you trust the code. This plugin runs with your account's permissions. No build, API key, pi or npm install is needed.
3. Keep the folder for the CLI. Add its `bin` directory to PATH, or replace `arkrouter` below with `node bin/arkrouter.mjs` from that folder. Windows also has `bin\arkrouter.cmd`.

## First use

Open Arkrouter in the sidebar or run:

```sh
arkrouter setup
arkrouter status
arkrouter route --role writer --level M --dry-run
```

Setup shows what Orca offers. It doesn't change any files or start a worker. Without a config, Arkrouter uses the default model with supported effort levels for each installed subscription agent. If there is no usable default, it tries the first model with a known effort. Use S, M or L for task size. A dry run doesn't reserve quota.

For example, the last command might suggest `--agent codex --model gpt-6.2-sol --effort medium`. The next two lines explain the quota and score. To actually start a worker from an Orca coordinator, use `arkrouter start --role writer --level M --spec-file task.md --worktree current` with your own task file. This uses your account.

**Orca does not let plugins change the model of a worker that starts as a chat.** Tell your coordinator to use `arkrouter start` or call `route` first and pass all three flags to Orca. Give it the [coordinator instructions](skills/arkrouter/SKILL.md). The plugin also offers `route` over local MCP. A launch hook alone cannot enforce a choice.

## Data and limits

- Automatic setup uses Orca's installed agents, model lists and account usage, not API credits. Installed does not mean signed in or entitled to every listed model. Unknown usage is not free quota. If all eligible pools reach the stop threshold (95% by default), routing can stop. The plugin never blocks a manual launch.
- Arkrouter reads local Orca tasks, worker reports, session metadata, usage readings and Git history to link results. It processes prompt labels and launch flags locally. Its event log stores identifiers, caller labels, model choices, reservations and outcomes, not full prompts. Logs, scores and quota caches stay on your machine. The MCP endpoint on `127.0.0.1:47632` is reachable by other local processes.
- Orca and the agents still contact their providers. Custom configurations can read local agent logs and a history file, query GitHub for CI results, or enable paid models. Benchmark runs and credit checks can cost money. Automatic setup does not run them.
- `arkrouter where` shows the data folder. A custom `config.json` replaces discovery. See [configuration](docs/DESIGN.md), [wiki](wiki/overview.md) and [tests](wiki/testing.md). Linux and Windows can route, but cannot verify callers for manual scores, `credits set` or `resets note` and `resets used`. On those systems, `record --limit` can pause a pool for up to five hours, but cannot shorten or end an existing pause.

[MIT license](LICENSE)
