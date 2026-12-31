#!/usr/bin/env node
/**
 * MCP Server for My Dev Notes VS Code Extension
 * Uses the official @modelcontextprotocol/sdk.
 * Reads/writes ~/.mydevnotes/data.json, keyed by the client's workspace root
 * or the reserved global scope key.
 */

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const {
  StdioServerTransport,
} = require("@modelcontextprotocol/sdk/server/stdio.js");
const { ErrorCode } = require("@modelcontextprotocol/sdk/types.js");
const { z } = require("zod");
const path = require("path");
const os = require("os");
const { fileURLToPath } = require("url");

const { version } = require("./package.json");
const {
  getScopeState,
  readDataFile,
  updateDataFile,
} = require("./src/dataFile.js");

const GLOBAL_FILE = path.join(os.homedir(), ".mydevnotes", "data.json");
const ROOTS_TIMEOUT_MS = 5000;
const workspaceArg = process.argv.find(
  (arg) => arg === "--workspace" || arg.startsWith("--workspace="),
);
const workspaceArgIndex = process.argv.indexOf("--workspace");
const configuredWorkspace = workspaceArg?.startsWith("--workspace=")
  ? workspaceArg.slice("--workspace=".length)
  : workspaceArgIndex >= 0
    ? process.argv[workspaceArgIndex + 1]
    : undefined;
if (
  workspaceArg &&
  (!configuredWorkspace || configuredWorkspace.startsWith("--"))
) {
  process.stderr.write(
    "MCP server error: --workspace requires a directory path.\n",
  );
  process.exit(1);
}
const cwdWorkspace = path.resolve(process.cwd());
let workspaceKey = path.resolve(
  configuredWorkspace || process.env.MYDEVNOTES_WORKSPACE || cwdWorkspace,
);
let workspaceKeyResolved = Boolean(
  configuredWorkspace || process.env.MYDEVNOTES_WORKSPACE,
);
let workspaceKeyPromise;
const GLOBAL_SCOPE_KEY = "::global::";
const SCHEMA_VERSION = 3;
const TAG_RE = /#([\p{L}\d_-]+)/gu;
const DATA_IMAGE_MARKDOWN_RE =
  /!\[([^\]]*)\]\(data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z\d+/]+={0,2})\)/gi;
const ATTACHMENT_MARKDOWN_RE = /!\[([^\]]*)\]\(attachment:(img-\d+)\)/gi;

const scopeSchema = z
  .enum(["project", "global"])
  .optional()
  .describe(
    "Data scope: project (current workspace) or global (visible everywhere). Defaults to project.",
  );

// Hints that let clients auto-approve reads and warn before data is lost.
const READ = { readOnlyHint: true, openWorldHint: false };
// Not idempotent: repeating a text match can resolve to a different item.
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
// Deletes or overwrites the user's content.
const DESTRUCTIVE = { ...WRITE, destructiveHint: true };

// ---- State helpers ----

function emptyState() {
  return { todos: [], groups: [], notes: [], schemaVersion: SCHEMA_VERSION };
}

async function resolveWorkspaceKey() {
  if (workspaceKeyResolved) {
    return workspaceKey;
  }
  if (!workspaceKeyPromise) {
    workspaceKeyPromise = (async () => {
      let roots = [];
      try {
        if (server.server.getClientCapabilities()?.roots) {
          ({ roots } = await server.server.listRoots(undefined, {
            timeout: ROOTS_TIMEOUT_MS,
          }));
        }
      } catch (error) {
        if (error.code === ErrorCode.RequestTimeout) {
          // The client may just be busy. Guessing could use another project's
          // data, so fail this call and ask again on the next one.
          throw new Error(
            "The MCP client did not report its workspace in time, so the project is unknown. Nothing was read or changed. Try again, use global scope, or configure --workspace.",
          );
        }
        process.stderr.write(
          `My Dev Notes: unable to list MCP roots; using process.cwd(): ${error.message}\n`,
        );
      }

      const fileRoots = roots.flatMap((root) => {
        try {
          const url = new URL(root.uri);
          return url.protocol === "file:"
            ? [path.resolve(fileURLToPath(url))]
            : [];
        } catch {
          return [];
        }
      });
      if (
        server.server.getClientCapabilities()?.roots &&
        fileRoots.length === 0
      ) {
        process.stderr.write(
          "My Dev Notes: MCP client returned no file workspace roots; using process.cwd().\n",
        );
      }
      if (fileRoots.length > 1) {
        const cwdRoot = fileRoots.find(
          (root) =>
            cwdWorkspace === root ||
            cwdWorkspace.startsWith(`${root}${path.sep}`),
        );
        if (!cwdRoot) {
          throw new Error(
            "Multiple MCP workspace roots are available and none contains process.cwd(). Configure --workspace or MYDEVNOTES_WORKSPACE for project-scoped tools.",
          );
        }
        workspaceKey = cwdRoot;
      } else if (fileRoots.length === 1) {
        workspaceKey = fileRoots[0];
      }
      workspaceKeyResolved = true;
      return workspaceKey;
    })().finally(() => {
      workspaceKeyPromise = undefined;
    });
  }
  return workspaceKeyPromise;
}

async function prepareScope(scope = "project") {
  if (scope !== "global") {
    await resolveWorkspaceKey();
  }
}

function stateKey(scope = "project") {
  if (scope !== "global" && !workspaceKeyResolved) {
    throw new Error("Project workspace has not been resolved.");
  }
  return scope === "global" ? GLOBAL_SCOPE_KEY : workspaceKey;
}

function migrateState(state, scope = "project") {
  state.notes = Array.isArray(state.notes) ? state.notes : [];
  state.schemaVersion = SCHEMA_VERSION;
  const now = Date.now();
  for (const todo of state.todos) {
    if (todo.done || (todo.snoozedUntil && todo.snoozedUntil <= now)) {
      todo.snoozedUntil = undefined;
    }
  }
  if (scope === "global") {
    state.currentTaskId = undefined;
  } else if (
    state.currentTaskId &&
    !state.todos.some(
      (todo) =>
        todo.id === state.currentTaskId &&
        !todo.done &&
        (!todo.snoozedUntil || todo.snoozedUntil <= Date.now()),
    )
  ) {
    state.currentTaskId = undefined;
  }
  return state;
}

function readState(scope = "project") {
  const state = getScopeState(readDataFile(GLOBAL_FILE), stateKey(scope));
  return migrateState(state ?? emptyState(), scope);
}

function scopeLabel(scope) {
  if (scope === "global") return "Global scope";
  const project = `Project: ${path.basename(workspaceKey) || workspaceKey} (${workspaceKey})`;
  return scope === "all" ? `${project} and global scope` : project;
}

/** Start a response with the data it covers, so a wrong project is obvious. */
function labelled(scope, response) {
  const [first, ...rest] = response.content;
  return {
    ...response,
    content: [
      { ...first, text: `${scopeLabel(scope)}\n${first.text}` },
      ...rest,
    ],
  };
}

/** Build a labelled response from the current state. */
async function viewState(scope, view) {
  await prepareScope(scope);
  return labelled(scope, view(readState(scope)));
}

/**
 * Apply `change` to freshly read state while holding the file lock, and save
 * unless the response it returns is an error. `change` must be synchronous.
 */
async function updateState(scope, change) {
  await prepareScope(scope);
  const key = stateKey(scope);
  const response = updateDataFile(GLOBAL_FILE, (data) => {
    const state = migrateState(getScopeState(data, key) ?? emptyState(), scope);
    const result = change(state);
    if (!result.isError) {
      data[key] = migrateState(state, scope);
    }
    return result;
  });
  return labelled(scope, response);
}

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 9);
}

/** Local calendar date, or undefined if the timestamp is missing or invalid. */
function formatDate(timestamp) {
  const date = new Date(timestamp ?? NaN);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** e.g. ` [created 2026-01-02, updated 2026-01-03]` */
function dates(timestamps) {
  const parts = Object.entries(timestamps).flatMap(([label, timestamp]) => {
    const date = formatDate(timestamp);
    return date ? [`${label} ${date}`] : [];
  });
  return parts.length ? ` [${parts.join(", ")}]` : "";
}

function todoDates(todo) {
  return dates({ created: todo.createdAt, completed: todo.completedAt });
}

function noteDates(note) {
  return dates({ created: note.createdAt, updated: note.updatedAt });
}

/** Single-line, image-free summary for lists and messages. */
function preview(text, maxLength = 60) {
  const oneLine = extractMarkdownImages(text, []).replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, maxLength)}...`
    : oneLine;
}

/**
 * Resolve a reference to exactly one item. An exact text match wins over
 * substring matches; anything still ambiguous is an error, never a guess.
 */
function findOne(items, { id, match, matchField, kind, textOf }) {
  if (id) {
    const item = items.find((candidate) => candidate.id === id);
    return item ? { item } : { error: `FAIL: No ${kind} with id "${id}"` };
  }
  const wanted = match?.trim().toLowerCase();
  if (!wanted) {
    return { error: `FAIL: Provide an id or ${matchField}` };
  }
  // Match the text agents see, not base64 image data.
  const visible = items.map((item) => ({
    item,
    text: extractMarkdownImages(textOf(item), []).trim().toLowerCase(),
  }));
  const exact = visible.filter(({ text }) => text === wanted);
  const matches = exact.length
    ? exact
    : visible.filter(({ text }) => text.includes(wanted));
  if (matches.length === 1) {
    return { item: matches[0].item };
  }
  if (matches.length === 0) {
    return { error: `FAIL: No ${kind} matching "${match}"` };
  }
  const shown = matches
    .slice(0, 10)
    .map(({ item }) => `    - ${preview(textOf(item))} (id: ${item.id})`);
  if (matches.length > shown.length) {
    shown.push(`    - ...and ${matches.length - shown.length} more`);
  }
  return {
    error: `FAIL: "${match}" matches ${matches.length} items. Retry with one of these ids:\n${shown.join("\n")}`,
  };
}

function findTodo(todos, { id, text_match }, kind = "TODO") {
  return findOne(todos, {
    id,
    match: text_match,
    matchField: "text_match",
    kind,
    textOf: (todo) => todo.text,
  });
}

function findNote(notes, { id, content_match }) {
  return findOne(notes, {
    id,
    match: content_match,
    matchField: "content_match",
    kind: "note",
    textOf: (note) => note.content,
  });
}

function findGroup(state, name) {
  const lower = name.toLowerCase();
  return state.groups.find((group) => group.name.toLowerCase() === lower);
}

function groupNotFound(state, name) {
  const names = state.groups.map((group) => `"${group.name}"`).join(", ");
  return `Group "${name}" not found. ${names ? `Available groups: ${names}` : "There are no groups in this scope"}.`;
}

/** Parse a wake time. A date without a time means the start of that local day. */
function parseWakeTime(until) {
  if (typeof until === "number") return until;
  const text = until.trim();
  return new Date(
    /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text,
  ).getTime();
}

// Keep in sync with webview/App.tsx tag parsing.
function tagsForTodo(todo) {
  const tags = new Set();
  for (const match of todo.text.matchAll(TAG_RE)) {
    tags.add(match[1].toLowerCase());
  }
  return [...tags];
}

function renumberGroup(state, groupId) {
  state.todos
    .filter((t) => t.groupId === groupId && !t.done && !t.snoozedUntil)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .forEach((todo, index) => {
      todo.sortOrder = index;
    });
}

function nextTodoSortOrder(todos, groupId) {
  return (
    todos
      .filter(
        (todo) => todo.groupId === groupId && !todo.done && !todo.snoozedUntil,
      )
      .reduce((max, todo) => Math.max(max, todo.sortOrder), -1) + 1
  );
}

function isValidBase64(data) {
  if (data.length % 4 === 1) return false;
  const normalized = data.replace(/=+$/, "");
  return (
    Buffer.from(data, "base64").toString("base64").replace(/=+$/, "") ===
    normalized
  );
}

/**
 * Replace embedded images with short references. `spans`, if given, collects
 * where each replacement sits, to map visible text back to stored text.
 */
function extractMarkdownImages(markdown, attachments, source = {}, spans = []) {
  let imageIndex = 0;
  let removed = 0;
  return markdown.replace(
    DATA_IMAGE_MARKDOWN_RE,
    (match, alt, mimeType, data, offset) => {
      const replaceWith = (text) => {
        const start = offset - removed;
        removed += match.length - text.length;
        spans.push({ start, end: start + text.length, removed });
        return text;
      };
      if (!isValidBase64(data)) {
        return replaceWith(
          alt ? `[invalid embedded image: ${alt}]` : "[invalid embedded image]",
        );
      }
      const id = `img-${++imageIndex}`;
      attachments.push({
        id,
        alt,
        mimeType:
          mimeType.toLowerCase() === "image/jpg"
            ? "image/jpeg"
            : mimeType.toLowerCase(),
        data,
        ...source,
      });
      return replaceWith(`![${alt}](attachment:${id})`);
    },
  );
}

/** Attachment references in `markdown` that name no image in `existingMarkdown`. */
function unknownImageRefs(markdown, existingMarkdown = "") {
  const attachments = [];
  const existing = extractMarkdownImages(existingMarkdown, attachments);
  const known = new Set(attachments.map(({ id }) => id));
  // References the user wrote literally, e.g. in a note about this syntax.
  for (const [, , id] of existing.matchAll(ATTACHMENT_MARKDOWN_RE)) {
    known.add(id.toLowerCase());
  }
  return [
    ...new Set(
      [...markdown.matchAll(ATTACHMENT_MARKDOWN_RE)]
        .map(([, , id]) => id.toLowerCase())
        .filter((id) => !known.has(id)),
    ),
  ];
}

/** Turn image references back into the embedded images they were read from. */
function restoreImages(newMarkdown, existingMarkdown) {
  const unknown = unknownImageRefs(newMarkdown, existingMarkdown);
  if (unknown.length > 0) {
    return {
      error: `it has no embedded image ${unknown.join(", ")}; keep the attachment references exactly as they were read`,
    };
  }
  const attachments = [];
  extractMarkdownImages(existingMarkdown, attachments);
  const byId = new Map(attachments.map((image) => [image.id, image]));
  return {
    text: newMarkdown.replace(ATTACHMENT_MARKDOWN_RE, (match, alt, id) => {
      const image = byId.get(id.toLowerCase());
      return image
        ? `![${alt}](data:${image.mimeType};base64,${image.data})`
        : match;
    }),
  };
}

/** Replace an item's text, restoring its embedded images from references. */
function editMarkdown(newMarkdown, existingMarkdown) {
  if (!newMarkdown.trim()) {
    return { error: "new text is blank; use the delete tool to remove it" };
  }
  return restoreImages(newMarkdown, existingMarkdown);
}

/** Map an offset in visible text to stored text; undefined inside an image. */
function storedOffset(spans, offset) {
  let removed = 0;
  for (const span of spans) {
    if (offset <= span.start) break;
    if (offset < span.end) return undefined;
    removed = span.removed;
  }
  return offset + removed;
}

/**
 * Replace the one place `oldText` appears in the text agents see. Everything
 * else is kept byte for byte, including embedded images.
 */
function replacePassage(markdown, oldText, newText) {
  if (!oldText) {
    return { error: "old_text is empty" };
  }
  const spans = [];
  const visible = extractMarkdownImages(markdown, [], {}, spans);
  const index = visible.indexOf(oldText);
  if (index === -1) {
    return {
      error:
        "old_text was not found; copy it exactly from get_note, including case and line breaks",
    };
  }
  if (visible.indexOf(oldText, index + 1) !== -1) {
    return {
      error:
        "old_text appears more than once; include more surrounding text to make it unique",
    };
  }
  const start = storedOffset(spans, index);
  const end = storedOffset(spans, index + oldText.length);
  if (start === undefined || end === undefined) {
    return {
      error: "old_text cuts through an image reference; include all of it",
    };
  }
  const replacement = restoreImages(newText, markdown);
  if (replacement.error) return replacement;
  const text =
    markdown.slice(0, start) + replacement.text + markdown.slice(end);
  if (!text.trim()) {
    return { error: "the note would be blank; use delete_note to remove it" };
  }
  return { text };
}

function imageData(markdown) {
  const images = [];
  extractMarkdownImages(markdown, images);
  return images.map(({ data }) => data).join();
}

/** Images can't be attached by reference when adding, so say so. */
function addedImageWarning(markdown) {
  const unknown = unknownImageRefs(markdown);
  return unknown.length > 0
    ? ` WARNING: ${unknown.join(", ")} will not display; images cannot be copied by reference`
    : "";
}

function formatTodos(
  todos,
  groups,
  { inlineGroup = false, currentTaskId } = {},
) {
  if (inlineGroup) {
    return todos
      .map((todo) => {
        const groupName = todo.groupId
          ? groups.find((g) => g.id === todo.groupId)?.name || "Unknown"
          : null;
        const groupTag = groupName ? ` [${groupName}]` : "";
        const current = todo.id === currentTaskId ? " [current]" : "";
        const snoozed = todo.snoozedUntil
          ? ` [snoozed until ${new Date(todo.snoozedUntil).toLocaleString()}]`
          : "";
        return `  - ${todo.text}${groupTag}${current}${snoozed} (id: ${todo.id})${todoDates(todo)}`;
      })
      .join("\n");
  }
  const grouped = {};
  for (const todo of todos) {
    const groupName = todo.groupId
      ? groups.find((g) => g.id === todo.groupId)?.name || "Unknown"
      : "Ungrouped";
    if (!grouped[groupName]) {
      grouped[groupName] = [];
    }
    grouped[groupName].push(todo);
  }
  const lines = [];
  for (const [groupName, items] of Object.entries(grouped)) {
    if (Object.keys(grouped).length > 1) {
      lines.push(`[${groupName}]`);
    }
    for (const todo of items) {
      const current = todo.id === currentTaskId ? " [current]" : "";
      const snoozed = todo.snoozedUntil
        ? ` [snoozed until ${new Date(todo.snoozedUntil).toLocaleString()}]`
        : "";
      lines.push(
        `  - ${todo.text}${current}${snoozed} (id: ${todo.id})${todoDates(todo)}`,
      );
    }
  }
  return lines.join("\n");
}

function contentResponse(text, attachments = [], isError = false) {
  const content = [{ type: "text", text }];
  for (const attachment of attachments) {
    const source = attachment.sourceType
      ? ` from ${attachment.sourceType} ${attachment.sourceId}`
      : "";
    const alt = attachment.alt ? ` (alt: "${attachment.alt}")` : "";
    content.push({
      type: "text",
      text: `Attachment ${attachment.id}${source}${alt}:`,
    });
    content.push({
      type: "image",
      data: attachment.data,
      mimeType: attachment.mimeType,
      _meta: {
        "mydevnotes/attachmentId": attachment.id,
        ...(attachment.sourceType
          ? {
              "mydevnotes/sourceType": attachment.sourceType,
              "mydevnotes/sourceId": attachment.sourceId,
            }
          : {}),
        ...(attachment.alt ? { "mydevnotes/alt": attachment.alt } : {}),
      },
    });
  }
  return {
    content,
    ...(isError ? { isError: true } : {}),
  };
}

function textResponse(text, isError = false) {
  return contentResponse(extractMarkdownImages(text, []), [], isError);
}

/** Report per-item results; an error only if every item failed. */
function itemsResponse(results, attachments = [], separator = "\n") {
  const failed = results.filter((result) => result.startsWith("FAIL:")).length;
  const summary =
    failed > 0 && failed < results.length
      ? `${failed} of ${results.length} items failed.\n`
      : "";
  return contentResponse(
    extractMarkdownImages(summary + results.join(separator), []),
    attachments,
    failed === results.length,
  );
}

function todosResponse(todos, groups, options = {}) {
  const attachments = [];
  const safeTodos = todos.map((todo) => ({
    ...todo,
    text: extractMarkdownImages(todo.text, attachments, {
      sourceType: "todo",
      sourceId: todo.id,
    }),
  }));
  return contentResponse(formatTodos(safeTodos, groups, options), attachments);
}

function todoResponse(todo, formatText) {
  const attachments = [];
  const safeText = extractMarkdownImages(todo.text, attachments, {
    sourceType: "todo",
    sourceId: todo.id,
  });
  return contentResponse(formatText(safeText), attachments);
}

// ---- Server setup ----

const server = new McpServer(
  {
    name: "mydevnotes",
    version,
  },
  {
    instructions:
      "My Dev Notes is the user's persistent TODO/task-list and notes store, with project-scoped and global data. When the user refers to 'my TODOs', 'my task list', 'my dev notes', 'my notes', or asks to list, add, update, complete, snooze, move, or delete them, use this server's tools unless the context clearly identifies source-code TODO comments or another task tracker. Project scope is the default and uses the current workspace; global scope is visible across workspaces. Use search or a list tool first when an exact id is not already known, then prefer ids for updates. Results start with the project or scope they cover; check it is the one the user means. list_notes only returns previews: use get_note to read a note's full content, and always do so before replacing one with edit_note. Use append_to_note or replace_in_note for partial changes.",
  },
);

// ---- TODO Tools ----

server.tool(
  "list_todos",
  "List the user's active TODOs/tasks stored in My Dev Notes. Optionally filter by group, tag, and project/global scope.",
  {
    scope: scopeSchema,
    group_name: z.string().optional().describe("Filter by group name"),
    tag: z
      .string()
      .optional()
      .describe("Filter by #tag (case-insensitive, omit #)"),
    include_snoozed: z
      .boolean()
      .optional()
      .describe("Include snoozed TODOs. Defaults to false."),
  },
  READ,
  async ({ scope = "project", group_name, tag, include_snoozed = false }) => {
    return viewState(scope, (state) => {
      const now = Date.now();
      let todos = state.todos.filter(
        (t) =>
          !t.done &&
          (include_snoozed || !t.snoozedUntil || t.snoozedUntil <= now),
      );
      if (group_name) {
        const group = findGroup(state, group_name);
        if (!group) {
          return textResponse(groupNotFound(state, group_name), true);
        }
        todos = todos.filter((t) => t.groupId === group.id);
      }
      if (tag) {
        const normalizedTag = tag.replace(/^#/, "").toLowerCase();
        todos = todos.filter((todo) =>
          tagsForTodo(todo).includes(normalizedTag),
        );
      }
      todos.sort((a, b) => a.sortOrder - b.sortOrder);
      if (todos.length === 0) {
        return textResponse(`No active TODOs in ${scope} scope.`);
      }
      return todosResponse(todos, state.groups, {
        currentTaskId: state.currentTaskId,
      });
    });
  },
);

server.tool(
  "list_completed_todos",
  "List the user's completed TODOs/tasks stored in My Dev Notes. Optionally filter by group and project/global scope.",
  {
    scope: scopeSchema,
    group_name: z.string().optional().describe("Filter by group name"),
  },
  READ,
  async ({ scope = "project", group_name }) => {
    return viewState(scope, (state) => {
      let todos = state.todos.filter((t) => t.done);
      if (group_name) {
        const group = findGroup(state, group_name);
        if (!group) {
          return textResponse(groupNotFound(state, group_name), true);
        }
        todos = todos.filter((t) => t.groupId === group.id);
      }
      todos.sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
      if (todos.length === 0) {
        return textResponse(`No completed TODOs in ${scope} scope.`);
      }
      return todosResponse(todos, state.groups, { inlineGroup: true });
    });
  },
);

const todoRef = z.object({
  text_match: z
    .string()
    .optional()
    .describe(
      "Text to match (case-insensitive substring). Fails if several TODOs match.",
    ),
  id: z
    .string()
    .optional()
    .describe("Exact TODO id (preferred over text_match)"),
});

server.tool(
  "add_todo",
  "Add one or more TODOs/tasks to the user's My Dev Notes task list.",
  {
    scope: scopeSchema,
    items: z
      .array(
        z.object({
          text: z.string().describe("The TODO text"),
          group_name: z
            .string()
            .optional()
            .describe("Group name (defaults to ungrouped)"),
        }),
      )
      .min(1)
      .describe("TODOs to add"),
  },
  WRITE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        if (!item.text.trim()) {
          results.push("FAIL: TODO text is blank");
          continue;
        }
        let groupId = "";
        if (item.group_name) {
          const group = findGroup(state, item.group_name);
          if (!group) {
            results.push(`FAIL: ${groupNotFound(state, item.group_name)}`);
            continue;
          }
          groupId = group.id;
        }
        const id = generateId();
        state.todos.push({
          id,
          text: item.text,
          done: false,
          createdAt: Date.now(),
          groupId,
          sortOrder: nextTodoSortOrder(state.todos, groupId),
        });
        const name = groupId
          ? state.groups.find((g) => g.id === groupId)?.name
          : "Ungrouped";
        results.push(
          `Added (${scope}): "${item.text}" (${name}) (id: ${id})${addedImageWarning(item.text)}`,
        );
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "complete_todo",
  "Complete one or more of the user's stored TODOs/tasks. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z.array(todoRef).min(1).describe("TODOs to complete"),
  },
  WRITE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(
          state.todos.filter((t) => !t.done),
          item,
          "active TODO",
        );
        if (error) {
          results.push(error);
          continue;
        }
        todo.done = true;
        todo.completedAt = Date.now();
        todo.snoozedUntil = undefined;
        if (scope === "project" && state.currentTaskId === todo.id) {
          state.currentTaskId = undefined;
        }
        results.push(`Completed: "${todo.text}"`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "uncomplete_todo",
  "Restore one or more of the user's completed TODOs/tasks to active. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z.array(todoRef).min(1).describe("TODOs to restore"),
  },
  WRITE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(
          state.todos.filter((t) => t.done),
          item,
          "completed TODO",
        );
        if (error) {
          results.push(error);
          continue;
        }
        todo.done = false;
        todo.completedAt = undefined;
        todo.snoozedUntil = undefined;
        const todosInGroup = state.todos.filter(
          (t) =>
            t.groupId === todo.groupId &&
            !t.done &&
            !t.snoozedUntil &&
            t.id !== todo.id,
        );
        todo.sortOrder = todosInGroup.length;
        results.push(`Restored: "${todo.text}"`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "delete_todo",
  "Permanently delete one or more of the user's stored TODOs/tasks. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z.array(todoRef).min(1).describe("TODOs to delete"),
  },
  DESTRUCTIVE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(state.todos, item);
        if (error) {
          results.push(error);
          continue;
        }
        state.todos = state.todos.filter((t) => t !== todo);
        if (scope === "project" && state.currentTaskId === todo.id) {
          state.currentTaskId = undefined;
        }
        results.push(`Deleted: "${todo.text}"`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "edit_todo",
  "Update or edit one or more of the user's stored TODOs/tasks. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z
      .array(
        todoRef.extend({
          new_text: z.string().describe("The new text for the TODO"),
        }),
      )
      .min(1)
      .describe("TODOs to edit"),
  },
  DESTRUCTIVE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(state.todos, item);
        if (error) {
          results.push(error);
          continue;
        }
        const oldText = todo.text;
        const edited = editMarkdown(item.new_text, oldText);
        if (edited.error) {
          results.push(`FAIL: TODO ${todo.id} not edited: ${edited.error}`);
          continue;
        }
        todo.text = edited.text;
        results.push(`Edited: "${oldText}" → "${item.new_text}"`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "move_todo",
  "Move one or more of the user's stored TODOs/tasks to a different group. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z
      .array(
        todoRef.extend({
          group_name: z
            .string()
            .optional()
            .describe("Target group name (omit to move to ungrouped)"),
        }),
      )
      .min(1)
      .describe("TODOs to move"),
  },
  WRITE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(state.todos, item);
        if (error) {
          results.push(error);
          continue;
        }
        const oldGroupId = todo.groupId;
        let newGroupId = "";
        let targetName = "Ungrouped";
        if (item.group_name) {
          const group = findGroup(state, item.group_name);
          if (!group) {
            results.push(`FAIL: ${groupNotFound(state, item.group_name)}`);
            continue;
          }
          newGroupId = group.id;
          targetName = group.name;
        }
        const todosInTarget = state.todos.filter(
          (t) =>
            t.groupId === newGroupId &&
            !t.done &&
            !t.snoozedUntil &&
            t.id !== todo.id,
        );
        todo.groupId = newGroupId;
        todo.sortOrder = todosInTarget.length;
        renumberGroup(state, oldGroupId);
        results.push(`Moved: "${todo.text}" → ${targetName}`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "snooze_todo",
  "Snooze one or more of the user's active TODOs/tasks until a timestamp or ISO date.",
  {
    scope: scopeSchema,
    until: z
      .union([z.number(), z.string()])
      .describe(
        "Wake time as epoch milliseconds or a date string. Times without a timezone are local; a date alone (YYYY-MM-DD) means the start of that day.",
      ),
    items: z.array(todoRef).min(1).describe("TODOs to snooze"),
  },
  WRITE,
  async ({ scope = "project", until, items }) => {
    const timestamp = parseWakeTime(until);
    if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
      return textResponse(
        `Invalid snooze time: ${until}. Use a future time.`,
        true,
      );
    }
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(
          state.todos.filter((t) => !t.done),
          item,
          "active TODO",
        );
        if (error) {
          results.push(error);
          continue;
        }
        todo.snoozedUntil = timestamp;
        if (scope === "project" && state.currentTaskId === todo.id) {
          state.currentTaskId = undefined;
        }
        renumberGroup(state, todo.groupId);
        results.push(
          `Snoozed: "${todo.text}" until ${new Date(timestamp).toLocaleString()}`,
        );
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "unsnooze_todo",
  "Wake one or more of the user's snoozed TODOs/tasks now. Match by id (preferred) or text.",
  {
    scope: scopeSchema,
    items: z.array(todoRef).min(1).describe("TODOs to wake"),
  },
  WRITE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: todo, error } = findTodo(
          state.todos.filter((t) => !t.done && t.snoozedUntil),
          item,
          "snoozed TODO",
        );
        if (error) {
          results.push(error);
          continue;
        }
        todo.snoozedUntil = undefined;
        const todosInGroup = state.todos.filter(
          (t) =>
            t.groupId === todo.groupId &&
            !t.done &&
            !t.snoozedUntil &&
            t.id !== todo.id,
        );
        todo.sortOrder = todosInGroup.length;
        results.push(`Woke: "${todo.text}"`);
      }
      return itemsResponse(results);
    });
  },
);

server.tool(
  "set_current_task",
  "Set or clear the user's current My Dev Notes task. Project scope only.",
  { id: z.string().nullable().describe("TODO id to pin, or null to clear") },
  WRITE,
  async ({ id }) => {
    return updateState("project", (state) => {
      if (!id) {
        state.currentTaskId = undefined;
        return textResponse("Cleared current task.");
      }
      const todo = state.todos.find(
        (t) => t.id === id && !t.done && !t.snoozedUntil,
      );
      if (!todo) {
        return textResponse(
          `No active, unsnoozed project TODO found with id "${id}".`,
          true,
        );
      }
      state.currentTaskId = id;
      return textResponse(`Current task: "${todo.text}"`);
    });
  },
);

server.tool(
  "get_current_task",
  "Get the user's current My Dev Notes task for this project.",
  {},
  READ,
  async () => {
    return viewState("project", (state) => {
      const todo = state.currentTaskId
        ? state.todos.find((t) => t.id === state.currentTaskId && !t.done)
        : undefined;
      if (!todo) {
        return textResponse("No current task set.");
      }
      return todoResponse(
        todo,
        (text) => `Current task: "${text}" (id: ${todo.id})${todoDates(todo)}`,
      );
    });
  },
);

// ---- Group Tools ----

server.tool(
  "list_groups",
  "List the groups organizing the user's stored My Dev Notes TODOs/tasks.",
  { scope: scopeSchema },
  READ,
  async ({ scope = "project" }) => {
    return viewState(scope, (state) => {
      const groups = state.groups.sort((a, b) => a.sortOrder - b.sortOrder);
      if (groups.length === 0) {
        return textResponse(
          `No groups in ${scope} scope. All TODOs are ungrouped.`,
        );
      }
      const lines = groups.map((g) => {
        const count = state.todos.filter(
          (t) => t.groupId === g.id && !t.done && !t.snoozedUntil,
        ).length;
        return `- ${g.name} (${count} active)`;
      });
      return textResponse(lines.join("\n"));
    });
  },
);

server.tool(
  "add_group",
  "Create a group for organizing the user's stored My Dev Notes TODOs/tasks.",
  { scope: scopeSchema, name: z.string().describe("Group name") },
  WRITE,
  async ({ scope = "project", name }) => {
    if (!name.trim()) {
      return textResponse("Group name is blank.", true);
    }
    return updateState(scope, (state) => {
      const exists = findGroup(state, name);
      if (exists) {
        return textResponse(`Group "${name}" already exists.`, true);
      }
      state.groups.push({
        id: generateId(),
        name,
        sortOrder: state.groups.length,
        collapsed: false,
      });
      return textResponse(`Created group (${scope}): "${name}"`);
    });
  },
);

server.tool(
  "rename_group",
  "Rename a group that organizes the user's stored My Dev Notes TODOs/tasks.",
  {
    scope: scopeSchema,
    old_name: z.string().describe("Current group name"),
    new_name: z.string().describe("New group name"),
  },
  WRITE,
  async ({ scope = "project", old_name, new_name }) => {
    if (!new_name.trim()) {
      return textResponse("New group name is blank.", true);
    }
    return updateState(scope, (state) => {
      const group = findGroup(state, old_name);
      if (!group) {
        return textResponse(groupNotFound(state, old_name), true);
      }
      const conflict = state.groups.find(
        (g) =>
          g.name.toLowerCase() === new_name.toLowerCase() && g.id !== group.id,
      );
      if (conflict) {
        return textResponse(`Group "${new_name}" already exists.`, true);
      }
      group.name = new_name;
      return textResponse(`Renamed group: "${old_name}" → "${new_name}"`);
    });
  },
);

server.tool(
  "delete_group",
  "Delete a My Dev Notes TODO/task group; its TODOs are moved to ungrouped.",
  { scope: scopeSchema, name: z.string().describe("Group name to delete") },
  DESTRUCTIVE,
  async ({ scope = "project", name }) => {
    return updateState(scope, (state) => {
      const group = findGroup(state, name);
      if (!group) {
        return textResponse(groupNotFound(state, name), true);
      }
      const affected = state.todos.filter((t) => t.groupId === group.id);
      for (const todo of affected) {
        todo.groupId = "";
      }
      state.groups = state.groups.filter((g) => g.id !== group.id);
      const msg =
        affected.length > 0
          ? `Deleted group "${name}". ${affected.length} TODO(s) moved to ungrouped.`
          : `Deleted group "${name}".`;
      return textResponse(msg);
    });
  },
);

// ---- Note Tools ----

const noteRef = z.object({
  content_match: z
    .string()
    .optional()
    .describe(
      "Text to match in note content (case-insensitive substring). Fails if several notes match.",
    ),
  id: z
    .string()
    .optional()
    .describe("Exact note id (preferred over content_match)"),
});

server.tool(
  "list_notes",
  "List the user's notes/scratch notes stored in My Dev Notes, with a short preview of each note. Use get_note to read full content and images.",
  { scope: scopeSchema },
  READ,
  async ({ scope = "project" }) => {
    return viewState(scope, (state) => {
      const notes = state.notes.sort((a, b) => a.sortOrder - b.sortOrder);
      if (notes.length === 0) {
        return textResponse(`No notes in ${scope} scope.`);
      }
      const lines = notes.map((n) => {
        const attachments = [];
        const safeContent = extractMarkdownImages(n.content, attachments);
        const attachmentList = attachments.length
          ? ` [attachments: ${attachments.map(({ id }) => id).join(", ")}]`
          : "";
        return `  - ${preview(safeContent, 80)}${attachmentList} (id: ${n.id})${noteDates(n)}`;
      });
      return textResponse(lines.join("\n"));
    });
  },
);

server.tool(
  "get_note",
  "Get the full, untruncated content of one or more of the user's notes stored in My Dev Notes. Match by id (preferred) or content.",
  {
    scope: scopeSchema,
    items: z.array(noteRef).min(1).describe("Notes to read"),
  },
  READ,
  async ({ scope = "project", items }) => {
    return viewState(scope, (state) => {
      const attachments = [];
      const results = [];
      for (const item of items) {
        const { item: note, error } = findNote(state.notes, item);
        if (error) {
          results.push(error);
          continue;
        }
        const safeContent = extractMarkdownImages(note.content, attachments, {
          sourceType: "note",
          sourceId: note.id,
        });
        results.push(
          `Note (id: ${note.id})${noteDates(note)}:\n${safeContent}`,
        );
      }
      return itemsResponse(results, attachments, "\n\n");
    });
  },
);

server.tool(
  "add_note",
  "Add a note or temporary scratch note to the user's My Dev Notes store. Supports markdown.",
  {
    scope: scopeSchema,
    content: z.string().describe("The note content (supports markdown)"),
  },
  WRITE,
  async ({ scope = "project", content }) => {
    if (!content.trim()) {
      return textResponse("Note content is blank.", true);
    }
    return updateState(scope, (state) => {
      const newNote = {
        id: generateId(),
        content,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sortOrder: state.notes.length,
      };
      state.notes.push(newNote);
      return textResponse(
        `Added note (${scope}): "${preview(content)}" (id: ${newNote.id})${addedImageWarning(content)}`,
      );
    });
  },
);

server.tool(
  "edit_note",
  "Update or edit one or more of the user's notes stored in My Dev Notes. Replaces the entire note, so read it with get_note first; for small changes prefer append_to_note or replace_in_note. Match by id (preferred) or content.",
  {
    scope: scopeSchema,
    items: z
      .array(
        noteRef.extend({
          new_content: z
            .string()
            .describe(
              "The complete new content for the note. Keep attachment:img-N references to preserve embedded images.",
            ),
        }),
      )
      .min(1)
      .describe("Notes to edit"),
  },
  DESTRUCTIVE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: note, error } = findNote(state.notes, item);
        if (error) {
          results.push(error);
          continue;
        }
        const edited = editMarkdown(item.new_content, note.content);
        if (edited.error) {
          results.push(`FAIL: Note ${note.id} not edited: ${edited.error}`);
          continue;
        }
        note.content = edited.text;
        note.updatedAt = Date.now();
        results.push(`Edited note ${note.id}: "${preview(note.content)}"`);
      }
      return itemsResponse(results);
    });
  },
);

/** Change one note's content; `edit` returns `{ text }` or `{ error }`. */
function updateNote(scope, ref, edit) {
  return updateState(scope, (state) => {
    const { item: note, error } = findNote(state.notes, ref);
    if (error) {
      return textResponse(error, true);
    }
    const edited = edit(note.content);
    if (edited.error) {
      return textResponse(
        `FAIL: Note ${note.id} not edited: ${edited.error}`,
        true,
      );
    }
    // Images are numbered by position, so removing one renumbers the rest.
    const renumbered = !imageData(edited.text).startsWith(
      imageData(note.content),
    );
    note.content = edited.text;
    note.updatedAt = Date.now();
    const warning = renumbered
      ? ". Its images changed; read it again before using attachment references"
      : "";
    return textResponse(
      `Edited note ${note.id}: "${preview(note.content)}"${warning}`,
    );
  });
}

server.tool(
  "append_to_note",
  "Add text to the end of one of the user's notes stored in My Dev Notes, leaving the rest untouched. Match by id (preferred) or content.",
  {
    scope: scopeSchema,
    ...noteRef.shape,
    text: z
      .string()
      .describe(
        "Markdown to append. It starts on a new line; begin with a newline for a separate paragraph.",
      ),
  },
  WRITE,
  async ({ scope = "project", text, ...ref }) =>
    updateNote(scope, ref, (content) => {
      if (!text.trim()) {
        return { error: "text is blank" };
      }
      const added = restoreImages(text, content);
      if (added.error) return added;
      const separator = !content || content.endsWith("\n") ? "" : "\n";
      return { text: content + separator + added.text };
    }),
);

server.tool(
  "replace_in_note",
  "Replace one passage in one of the user's notes stored in My Dev Notes, leaving the rest untouched. Fails unless the passage appears exactly once. Match the note by id (preferred) or content.",
  {
    scope: scopeSchema,
    ...noteRef.shape,
    old_text: z
      .string()
      .describe(
        "The passage to replace, exactly as get_note returns it (case-sensitive). Must appear only once in the note.",
      ),
    new_text: z
      .string()
      .describe("The replacement. An empty string removes the passage."),
  },
  DESTRUCTIVE,
  async ({ scope = "project", old_text, new_text, ...ref }) =>
    updateNote(scope, ref, (content) =>
      replacePassage(content, old_text, new_text),
    ),
);

server.tool(
  "delete_note",
  "Permanently delete one or more of the user's notes stored in My Dev Notes. Match by id (preferred) or content.",
  {
    scope: scopeSchema,
    items: z.array(noteRef).min(1).describe("Notes to delete"),
  },
  DESTRUCTIVE,
  async ({ scope = "project", items }) => {
    return updateState(scope, (state) => {
      const results = [];
      for (const item of items) {
        const { item: note, error } = findNote(state.notes, item);
        if (error) {
          results.push(error);
          continue;
        }
        state.notes = state.notes.filter((n) => n !== note);
        results.push(`Deleted note: "${preview(note.content)}"`);
      }
      return itemsResponse(results);
    });
  },
);

// ---- Search ----

/** Text to search: what the user sees, with images reduced to their alt text. */
function searchableText(markdown) {
  return extractMarkdownImages(markdown, [])
    .replace(ATTACHMENT_MARKDOWN_RE, "![$1]")
    .replace(/\s+/g, " ")
    .trim();
}

/** The part of `text` around `index`. */
function excerpt(text, index) {
  const start = Math.max(0, index - 60);
  const end = start + 160;
  return `${start > 0 ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`;
}

server.tool(
  "search",
  "Search the user's My Dev Notes notes and TODOs/tasks, including snoozed and completed ones. Returns matching excerpts with ids; use get_note to read a full note.",
  {
    query: z
      .string()
      .describe(
        "Words to find (case-insensitive). Items must contain every word, in any order; exact phrases rank first.",
      ),
    scope: z
      .enum(["all", "project", "global"])
      .optional()
      .describe(
        "Search the current project, global data, or all (both). Defaults to all.",
      ),
    type: z
      .enum(["note", "todo"])
      .optional()
      .describe("Limit results to notes or TODOs. Defaults to both."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Maximum results. Defaults to 20."),
  },
  READ,
  async ({ query, scope = "all", type, limit = 20 }) => {
    const phrase = query.trim().replace(/\s+/g, " ").toLowerCase();
    if (!phrase) {
      return textResponse("Search query is blank.", true);
    }
    await prepareScope(scope);
    const words = phrase.split(" ");
    const matches = [];
    const addMatch = (markdown, changedAt, format) => {
      const text = searchableText(markdown);
      const lower = text.toLowerCase();
      if (!words.every((word) => lower.includes(word))) return;
      const phraseIndex = lower.indexOf(phrase);
      matches.push({
        isPhrase: phraseIndex !== -1,
        changedAt: changedAt || 0,
        line: format(
          excerpt(
            text,
            phraseIndex !== -1 ? phraseIndex : lower.indexOf(words[0]),
          ),
        ),
      });
    };
    for (const itemScope of scope === "all" ? ["project", "global"] : [scope]) {
      const state = readState(itemScope);
      for (const note of type === "todo" ? [] : state.notes) {
        addMatch(
          note.content,
          note.updatedAt,
          (text) =>
            `  - [${itemScope} note] ${text} (id: ${note.id})${noteDates(note)}`,
        );
      }
      for (const todo of type === "note" ? [] : state.todos) {
        const status = todo.done
          ? "completed "
          : todo.snoozedUntil
            ? "snoozed "
            : "";
        addMatch(
          todo.text,
          todo.completedAt || todo.createdAt,
          (text) =>
            `  - [${itemScope} ${status}TODO] ${text} (id: ${todo.id})${todoDates(todo)}`,
        );
      }
    }
    matches.sort(
      (a, b) => b.isPhrase - a.isPhrase || b.changedAt - a.changedAt,
    );
    if (matches.length === 0) {
      return labelled(scope, textResponse(`No matches for "${query}".`));
    }
    const shown = matches.slice(0, limit);
    const summary =
      shown.length < matches.length
        ? `Showing ${shown.length} of ${matches.length} matches. Use more specific words or a higher limit to see the rest.`
        : `${matches.length} ${matches.length === 1 ? "match" : "matches"}.`;
    return labelled(
      scope,
      textResponse([summary, ...shown.map(({ line }) => line)].join("\n")),
    );
  },
);

// ---- Start ----

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`MCP server error: ${err.message}\n`);
  process.exit(1);
});
