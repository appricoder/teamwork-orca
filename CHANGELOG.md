# Changelog

## 1.0.0 - 2026-12-06

First release.

- Teamwork tasks in a sidebar panel: assigned, unassigned, followed or everyone's, with due date filters (overdue, today, this week), project filter and search.
- Task detail with description, workflow stage and the newest comments. Unread comments are counted in the list.
- Comment, complete, move to another workflow stage, or open the task on Teamwork.
- Start: creates an Orca workspace for the task and launches an agent with a prompt built from the task. Optionally moves the task to "In progress" and comments on it.
- Agent status next to the task and an In progress tab.
- Connecting with an API key or a token from `npx @teamwork/get-bearer-token`, stored in Orca's plugin secrets.
- Setup help for the Teamwork MCP server, so agents can read and comment on tasks.
