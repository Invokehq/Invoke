# Invoke

**Execution reliability infrastructure for AI agents** — governed tool calls with budgets, approvals, and receipts you can query. A retry never repeats the action.

> **Invoke** = the platform you deploy to. **Foundry** = the thing you build with.

## Using Claude Code? Two commands

```bash
claude plugin marketplace add Invokehq/Invoke
claude plugin install invoke@invoke
```

Open Claude Code in the project you want governed and say **"integrate Invoke"**.
The plugin registers the Foundry MCP gateway (zero preinstall, runs via `npx`) and
two skills that teach the agent to route consequential actions through the governed
ledger — receipts, budgets, approvals, retries that don't repeat the action. Check any
run afterwards:

```bash
npx -y @invokehq/foundry receipts --verify   # recompute the receipt chain
```

Details: [`claude-plugin/`](./claude-plugin).

## Packages

| Package | Command | What it is |
|---|---|---|
| [`foundry/`](./foundry) — `@invokehq/foundry` | `foundry` | Forge agents locally with a governed workspace (a retry never repeats the action, receipts you can query, **no account needed**). `foundry login` + `foundry push` graduate the workspace to Invoke. |
| [`claude-plugin/`](./claude-plugin) | `claude plugin install invoke@invoke` | Claude Code plugin: the Foundry MCP gateway + governance skills in one install. |

```bash
npm install -g @invokehq/foundry
foundry init && foundry run          # governed local execution in ~30 seconds
```

See [`foundry/README.md`](./foundry/README.md) for the full command set.
