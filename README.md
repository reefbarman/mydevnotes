# My Dev Notes

A VS Code sidebar extension for managing workspace-scoped TODOs and scratch pad notes, with MCP server integration for AI agents.

## Features

- **TODOs** — Add, edit, check off, snooze, pin as current task, and drag-reorder tasks. Organize with named groups.
- **Project + Global scopes** — Keep project-specific work separate from global notes that are visible in every workspace.
- **Notes** — Markdown scratch pad notes. Write in markdown, see rendered output. Double-click to edit.
- **Search + tags** — Filter TODOs and notes from the sidebar. Add `#tags` in TODO text and click tag chips to filter.
- **Groups** — Create named groups to organize TODOs. Drag to reorder groups.
- **Archive** — Completed TODOs are archived for 7 days, then auto-cleaned.
- **Collapsible sections** — Collapse TODOs, Notes, and individual groups.
- **MCP Server** — AI agents (e.g. Claude Code) can read and manage your TODOs and notes across project/global scopes.

## Installation

### VS Code Extension

1. Clone the repo and install dependencies:

   ```sh
   git clone https://github.com/reefbarman/mydevnotes.git
   cd mydevnotes
   npm install
   ```

2. Build the extension:

   ```sh
   npm run compile
   npm run bundle:mcp
   npm run bundle:webview
   ```

3. Install locally in VS Code — either:
   - Open the repo in VS Code, press `F5` to launch the Extension Development Host, or
   - Package and install the `.vsix`:

     ```sh
     npx @vscode/vsce package
     code --install-extension mydevnotes-*.vsix
     ```

4. The "My Dev Notes" icon will appear in the activity bar sidebar.

### MCP Server (for AI agents)

The extension can auto-register its MCP server with Claude Code. On first activation you'll be prompted to enable this. If you choose "Enable", it writes the following to `~/.claude.json`:

```json
{
  "mcpServers": {
    "mydevnotes": {
      "command": "node",
      "args": ["/path/to/extension/out/mcp-server.js"]
    }
  }
}
```

To register manually, add the above to your `~/.claude.json` (updating the path to point to the installed extension's `out/mcp-server.js`).

For project-scoped data, the MCP server uses an explicit `--workspace` argument or `MYDEVNOTES_WORKSPACE` environment variable when provided, then a workspace root advertised by the MCP client, and finally `process.cwd()` for clients that do not support roots. With multiple roots, the root containing `process.cwd()` is used; otherwise configure an explicit workspace. The resolved workspace is cached for the MCP connection, so reconnect after changing roots. If a client that supports roots does not answer within 5 seconds, project-scoped calls fail without touching any data and the next call asks again; configure an explicit workspace if that keeps happening.

Place `--workspace` after the server script in a manual configuration:

```json
{
  "mcpServers": {
    "mydevnotes": {
      "command": "node",
      "args": [
        "/path/to/extension/out/mcp-server.js",
        "--workspace=/path/to/project"
      ]
    }
  }
}
```

You can control auto-registration via the `mydevnotes.mcpAutoRegister` setting (see Configuration below).

## MCP Tools

### TODO Tools

| Tool                   | Description                                                         |
| ---------------------- | ------------------------------------------------------------------- |
| `list_todos`           | List active TODOs (optional scope, group, tag, and snoozed filters) |
| `list_completed_todos` | List completed TODOs                                                |
| `add_todo`             | Add one or more TODOs                                               |
| `complete_todo`        | Mark TODOs as completed                                             |
| `uncomplete_todo`      | Restore completed TODOs                                             |
| `delete_todo`          | Permanently delete TODOs                                            |
| `edit_todo`            | Edit TODO text                                                      |
| `move_todo`            | Move TODOs between groups                                           |
| `snooze_todo`          | Snooze TODOs until an epoch-ms or date string (local time)          |
| `unsnooze_todo`        | Wake snoozed TODOs now                                              |
| `set_current_task`     | Pin or clear the current project task                               |
| `get_current_task`     | Show the current project task                                       |
| `list_groups`          | List all groups                                                     |
| `add_group`            | Create a new group                                                  |
| `rename_group`         | Rename a group                                                      |
| `delete_group`         | Delete a group                                                      |

### Note Tools

| Tool              | Description                                     |
| ----------------- | ----------------------------------------------- |
| `list_notes`      | List all notes with preview                     |
| `get_note`        | Get the full content of one or more notes       |
| `add_note`        | Add a note (supports markdown)                  |
| `append_to_note`  | Add text to the end of a note                   |
| `replace_in_note` | Replace one passage that appears once in a note |
| `edit_note`       | Edit note content (replaces the full note)      |
| `delete_note`     | Delete a note                                   |

### Search

| Tool     | Description                                                                |
| -------- | -------------------------------------------------------------------------- |
| `search` | Find notes and TODOs, including snoozed and completed ones, by their words |

`search` covers the current project and global scope by default; use `scope` (`all`, `project`, `global`), `type` (`note`, `todo`), and `limit` (default 20) to narrow it. Items must contain every word. Exact phrases come first, then the most recently changed.

Most MCP tools accept an optional `scope` parameter: `"project"` (default, keyed by the resolved workspace path) or `"global"` (shared everywhere). `set_current_task` and `get_current_task` are project-only.

Items can be matched by id (preferred) or by text. A text match must identify one item: an exact match wins, and if several items still match, nothing is changed and the candidates are listed with their ids.

When a call covers several items, each one is reported separately. The result is marked as an error only if every item failed; otherwise it includes a count of the failures.

Results that use stored data start with the project name and path, or `Global scope`. TODOs and notes include their created, completed, or updated dates in local time.

Every tool has MCP annotations. Listing and reading tools are read-only, and tools that delete or overwrite content are marked destructive, so clients can decide when to ask for approval.

Embedded images are returned as MCP image content by `list_todos`, `list_completed_todos`, `get_current_task`, and `get_note`. Their inline data URLs are replaced with compact `attachment:img-N` Markdown references in the text response. `list_notes` only names a note's attachments. Keep the references when editing to preserve the images; an edit that references an image the item does not have is rejected.

## Configuration

| Setting                      | Description                                             | Default |
| ---------------------------- | ------------------------------------------------------- | ------- |
| `mydevnotes.mcpAutoRegister` | Auto-register MCP server (`enabled`, `disabled`, `ask`) | `ask`   |

## Data Storage

State is stored in `~/.mydevnotes/data.json`, keyed by workspace path. Global items use the reserved key `::global::`. This keeps your project directories clean — no per-project config files or `.gitignore` entries needed.

The sidebar and MCP server lock the file (`data.json.lock`) and re-read it before every change, so they do not overwrite each other. The version before the latest change is kept as `data.json.bak`.

If `data.json` is damaged, both refuse to change it and report the problem. To recover, repair the file or copy `data.json.bak` over it.

Current schema version is 3. Older extension/MCP versions can read the file shape but will not understand snoozed TODO behavior or current-task clearing rules.
