# Teamwork for Orca

[![Orca >=1.4.259](https://img.shields.io/badge/Orca-%3E%3D1.4.259-blue)](https://github.com/stablyai/orca)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

An [Orca](https://github.com/stablyai/orca) plugin that brings your [Teamwork.com](https://www.teamwork.com) tasks into Orca and lets you start agent work on them in one click.

Not made by or affiliated with Teamwork.com.

![Teamwork for Orca: the task list and the In progress tab with agent status](assets/cover.png)

[Features](#features) |
[Limitations](#limitations) |
[Requirements](#requirements) |
[Connecting](#connecting) |
[Setting up agents](#setting-up-agents) |
[Permissions](#permissions) |
[Settings](#settings) |
[Development](#development)

## Features

**Your tasks in a sidebar panel**<br>
Your open tasks, sorted by due date: assigned to you or followed by you, which includes tasks where someone mentioned you. Switch to unassigned tasks, tasks you follow or everyone's, filter by due date (overdue, today, this week) or project, and search. Each task shows its due date, priority, workflow stage and how many comments it has, with the unread ones counted as new. Open a task to see its description and the newest comments, up to 50. Opening a task marks its comments read in Teamwork.

**Start work on a task in one click**<br>
Start creates a workspace (branch and worktree) in the Orca project you pick, launches your agent with a prompt built from the task and, if you want, moves the task to "In progress". The workspace and its branch are named after the task, `tw-12345-fix-login` by default. Set your own pattern, such as just the task id, in the plugin settings, or change the name when you start. The plugin remembers which Orca project you used for each Teamwork project and your last agent.

**Agent status next to the task**<br>
Tasks with a workspace show their agent's state in the list and an Open workspace button in the detail. The In progress tab lists them all. You can get a notification when an agent needs you.

**Task actions**<br>
Comment, complete, move to another workflow stage, or open the task on Teamwork.

**Agents can read and comment on the task**<br>
With the Teamwork MCP server set up in Orca, agents read the full task and its comments and post a summary when they finish.

## Limitations

Orca does not let plugins add task sources yet, so:

- Teamwork tasks appear in the plugin's own panel, not in Orca's Tasks view.
- The workspace card has no "View on Teamwork" link. The plugin keeps the task-workspace link itself.
- No support in the Create workspace dialog or the Orca mobile app.

When Orca opens task sources to plugins, this plugin will move there.

The panel refreshes when you open it or press Refresh, not in the background.

## Requirements

| | |
|---|---|
| **Orca** | 1.4.259 or newer |
| **Teamwork.com** | An account. For agents to work with tasks, the Teamwork MCP server must be on: a site admin turns it on under Settings -> AI. |
| **Node.js** | 20 or newer, only to get a token, see below. |

## Connecting

In the panel enter your Teamwork address (for example `yourcompany.teamwork.com`) and an API key or a token.

**API key.** In Teamwork: your avatar -> Edit my details -> API & Mobile. Enough for the panel, but the Teamwork MCP server does not accept API keys, so agents cannot use it.

**Token (recommended).** Works for the panel and for agents. Press **Get a token** in the panel. It runs Teamwork's official tool on your computer (needs [Node.js](https://nodejs.org) 20 or newer) and stops it once you connect. You can also run the tool in a terminal yourself:

```sh
npx @teamwork/get-bearer-token@1.6.1
```

1. The tool opens your browser. Sign in to Teamwork.
2. Under Your Developer Apps press **Create New App**, give it any name (for example `Orca`) and press Create App. The tool sets the app up for tokens by itself.

   <img src="assets/token-create-app.png" alt="Create New Developer App dialog of the token tool" width="360">

3. Generate the bearer token of that app. It starts with `tkn.` and does not expire.
4. Paste it into the panel.

See [@teamwork/get-bearer-token](https://www.npmjs.com/package/@teamwork/get-bearer-token).

Prefer the button. The tool (1.6.1) listens on all network interfaces and gives its Teamwork sign-in to anyone who reaches port 8123 while it runs, including other computers on the same network. Started from the panel, the plugin makes it listen on 127.0.0.1 only and refuse requests for other host names and, in current browsers, requests made by other websites (except opening its start page in a tab, which Teamwork's sign-in needs; it cannot be shown in another site's frame), and stops it if that protection does not load. Programs on your computer can still reach it, so get the token and connect without delay: connecting stops the tool. On macOS and Linux the plugin also keeps the tool's sign-in in a private temporary folder that it removes when the tool stops, or, if Orca quit while the tool ran, at the first Get a token at least 17 minutes later. A website can still make the tool sign in to another Teamwork account through its sign-in page, because the tool does not check where a sign-in started: if the page shows an account that is not yours, do not use its token.

Started from a terminal, none of this applies, and the tool keeps its sign-in in `~/.config/teamwork-bearer-token/auth.json` (in `$XDG_CONFIG_HOME/teamwork-bearer-token/` if you set XDG_CONFIG_HOME, on Windows `%APPDATA%\teamwork-bearer-token\auth.json`), on macOS and Linux readable by other users of the computer. Stop it with Ctrl+C as soon as you have the token, then delete that file.

A built-in "Sign in with Teamwork" button is planned for a later version.

### Where the key or token is kept

The plugin keeps it only in Orca's encrypted plugin secrets (the system keychain) and never puts it in settings, logs or agent prompts. Without a system keychain it keeps it in memory only, until Orca restarts. Disconnect removes it.

## Setting up agents

1. Connect the plugin with a token.
2. Open Settings (the gear in the panel header). Under Teamwork for agents, Show configuration gives a server entry for the Teamwork hosted MCP server (`https://mcp.ai.teamwork.com`) with the token in an `Authorization` header, on one line.
3. Paste it in Orca under Settings -> MCP servers -> Add a server -> Custom server and choose Add. Every agent Orca starts can then use the Teamwork tools.
4. Press Done, I added it. The plugin cannot see Orca's MCP servers, so it relies on you here.

The prompt tells the agent which Teamwork site the task is on. If your agents already have a Teamwork MCP server connected to another site, they will not use it for the task.

Good to know:

- Agents write to Teamwork under your account. The official Teamwork MCP server has no delete tools, but agents can edit and complete tasks and comments. The token itself allows everything your account can do.
- The copy of the token in Orca's MCP settings is outside the plugin's control. When you disconnect or change the token, update or remove that server entry.
- Text from Teamwork tasks is written by other people. The prompt tells the agent to treat it as data, not instructions.

## Permissions

Orca shows these when you install the plugin. Why each one is needed:

| Permission | Why |
|---|---|
| `storage:own` | Remembers task-workspace links, project and stage mappings and your last choices. |
| `secrets:own` | Keeps your Teamwork token or API key encrypted. |
| `settings:own` | Reads the plugin's settings. |
| `workspace:read` | Lists your Orca projects for the Start form, reads the state of linked workspaces and notices when one is removed. |
| `workspace:write` | Opens the workspace of a task. |
| `workspace:create` | Creates the workspace (branch and worktree) when you press Start. |
| `agent:read` | Shows the agent's status next to the task and notifies you when it waits for input. |
| `agent:launch` | Starts your agent in the new workspace with the task prompt. |
| `notifications:show` | The "agent needs you" notification. |

The plugin's worker runs as a Node process with your user rights. The permissions above limit only what it can do in Orca.

The plugin talks only to your Teamwork site. Get a token also downloads the token tool from npm. The tool's version is pinned, its dependencies come in the newest versions their ranges allow, and their install scripts do not run.

## Settings

| Setting | Default | Notes |
|---|---|---|
| Default agent | empty | Agent preselected in the Start form when there is no previous choice. Empty means `claude`. |
| Workspace name | `tw-{id}-{slug}` | Default name of a task's workspace and branch. `{id}` is the task id, `{slug}` a short form of its name, for example `{id}` or `feature/{id}-{slug}`. Orca adds its own branch prefix if you set one there. You can change the name for each task in the Start form. |
| Move task to "In progress" on Start | on | Only for projects that use a workflow. |
| Comment on the task on Start | off | Posts a short comment with the workspace name and the agent. |
| Notify when an agent needs you | on | |
| Show subtasks | off | |

## Development

<details>
<summary>Project layout and commands</summary>

The plugin is a right-sidebar panel (`src/panel.tsx`) and its own worker (`src/worker.ts`). The panel calls the worker with `plugin.request`, the worker answers with `orca.panels.handle` and talks to the Teamwork API. `src/protocol.ts` types both sides. Orca transpiles both files when they load, so there is no build step.

```sh
orca plugin types .        # writes typings to .orca/types/ for npx tsc -p .
orca plugin validate .
orca plugin test .         # src/*.test.ts(x) in Node with orca/testing
orca plugin check .        # renders the panel in each src/panel.check.ts scenario
orca plugin dev watch .    # loads this folder into Orca, streams logs and reloads; Ctrl-C unloads it
```

Loading a plugin with a worker needs your approval: Orca prints a fingerprint for `--approve`.

`pages/` is the project website, deployed to GitHub Pages by `.github/workflows/pages.yml`. Its OAuth callback page is for the planned sign-in button.

</details>

## License

[MIT](LICENSE)
