# Changelog

## 1.0.1 - 2026-12-07

Security fixes. If you pressed Get a token in 1.0.0, delete `~/.config/teamwork-bearer-token/auth.json` (`$XDG_CONFIG_HOME/teamwork-bearer-token/auth.json` if you set XDG_CONFIG_HOME, on Windows `%APPDATA%\teamwork-bearer-token\auth.json`): it holds the token tool's Teamwork sign-in, and on macOS and Linux other users of the computer can read it.

- Get a token keeps the token tool on this computer. Teamwork's tool listens on all network interfaces and hands its Teamwork sign-in to anyone who asks; the plugin now makes it listen on 127.0.0.1 only and refuse requests for other host names (DNS rebinding) and, in current browsers, requests made by other websites, except opening its start page in a tab, which Teamwork's sign-in needs. Its pages cannot be shown in another site's frame. It stops the tool if this protection does not load. Programs on this computer can still reach it while it runs.
- On macOS and Linux, Get a token keeps the tool's sign-in in a private temporary folder removed when the tool stops (if Orca quit first, at the first Get a token at least 17 minutes later), not in `~/.config/teamwork-bearer-token/`.
- Get a token runs the token tool without npm install scripts.
- The description block in the agent prompt ends with a marker that is new for every prompt, so text in a task description cannot end it early and pose as instructions.

## 1.0.0 - 2026-12-06

First release.

- Teamwork tasks in a sidebar panel: assigned, unassigned, followed or everyone's, with due date filters (overdue, today, this week), project filter and search.
- Task detail with description, workflow stage and the newest comments. Unread comments are counted in the list.
- Comment, complete, move to another workflow stage, or open the task on Teamwork.
- Start: creates an Orca workspace for the task and launches an agent with a prompt built from the task. Optionally moves the task to "In progress" and comments on it.
- Agent status next to the task and an In progress tab.
- Connecting with an API key or a token from `npx @teamwork/get-bearer-token`, stored in Orca's plugin secrets.
- Setup help for the Teamwork MCP server, so agents can read and comment on tasks.
