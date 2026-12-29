---
name: permissions
description: Explains the active Pi permission policy, why a tool call was blocked or needs confirmation, and what to do instead of retrying. Load this when a tool call is blocked, a command asks for confirmation, or a path is rejected as outside the project.
---

# Permissions

Pi evaluates a rule-based permission policy in front of tool calls. Rules are checked in order and the first match wins. The active mode sets the defaults.

| Mode | Behaviour |
|---|---|
| `plan` | Read-only. Writes and edits are blocked, bash always asks. |
| `workspace-write` | Bash asks unless a rule allows it. Paths outside the project follow `externalPath`. |
| `auto` | Like `workspace-write`, but a decision model may auto-approve an ask. It escalates a call that loses data, sends data the request did not ask to send, or changes remote state. Escalation names the reason. |
| `full-access` | No path restriction and no bash confirmation. |

## When a call is blocked or asks

A block is final for that call. Do not retry it, rephrase it, or split it into smaller calls to slip past the rule. Tell the user what was blocked and ask how to proceed.

An ask means the user decides. "Allow once" covers that call only. The other options scope the approval to the session, to the whole tool, to a path, or permanently. For a namespaced MCP tool (`mcp__<server>__<tool>`), allowing the tool covers every tool on that MCP server.

The Bash prompt can also edit the command being allowed: the edited text matches exactly unless it ends with ` *`, which allows that prefix. Either edit applies to the session or permanently.

## Protected resources

Some paths are protected regardless of other rules: `.env` files and key material, `.aws`/`.ssh`/`.gnupg`, Git hooks and config, shell startup files, developer config, the MCP config, and editor directories.

Reads and writes ask by default. The human decides with a diff preview, and the auto-mode classifier never sees these calls. Writes ask rather than block because routine work needs them: `git checkout -b` and `git push -u` write `.git/config`, `pre-commit install`/`lefthook install` write `.git/hooks`, and worktree setup writes `.env`.

Detection is best effort. Bash prompts only when a command names a literal env path (`cat .env`, `cp .env.example .env`); a config write that git performs itself is not attributed to this policy. While a direction is `ask`, the OS sandbox does not deny those paths, because the sandbox cannot prompt. Set `readAction` or `writeAction` to `"block"` to harden every protected path in both layers, and use `addDenyRead`/`addDenyWrite`/`unprotectRead`/`unprotectWrite` for individual patterns.

Env templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults`) are read-exempt inside the project by default. To let a project's own env file be read by the agent (for tests, dev servers, or worktree setup), add a workspace-scoped exception instead of unprotecting `.env` globally:

```jsonc
"protectedResources": { "workspaceRead": ["**/.env", "**/.env.*"] }
```

Exceptions only apply to resolved paths inside the workspace, and writes stay protected.

## Sandbox

When the OS sandbox is active, it is the boundary for shell commands, so bash does not ask for confirmation per command. Segments that are dangerous regardless of the sandbox (`rm`, `sudo`, `chmod`, `git push`, `git reset --hard`, shell loops) still stop and ask. If the sandbox is unavailable, every bash command asks again.

Bash writes are limited to the workspace, a session temporary directory, and regenerable user state: the platform cache directory, `~/.cache`, `~/.local/share`, `~/.local/state`, and `~/Library/Caches`. `~/.config` and `~/.local/bin` stay out on purpose. Add more with `sandbox.addAllowWrite`.

While the sandbox is active, Pi's sandbox temp directory counts as internal for filesystem tools, so `read`, `write`, `edit`, `grep`, `find`, `ls`, and `code_intel` use it without an external-path prompt. Protected resource rules still apply, and plan mode still blocks writes and edits.

A denied write is a policy decision, not a bug: ask the user instead of retrying with another path. Denials are reported as a `<sandbox_violations>` block at the end of the command output, because the OS layer cannot prompt while the command runs. Plan mode allows no writes apart from temporary state.

## Adding rules

Only the user edits `~/.pi/agent/permissions.jsonc`. Ask for a rule instead of working around a block. A rule is `{ tool, match?, action, reason? }` with action `allow`, `block`, or `ask`. `match` accepts a regex, or shorthand such as `"rg *"` for a bash command prefix.

The user can inspect the policy with `/permissions`, `/permissions verbose`, and `/permissions approvals`.

Project-local `.pi/permissions.jsonc` is ignored unless the global config sets `"projectConfig"` to `"trusted"` or `"always"`.
