const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const {
  StdioClientTransport,
} = require("@modelcontextprotocol/sdk/client/stdio.js");
const {
  ListRootsRequestSchema,
} = require("@modelcontextprotocol/sdk/types.js");
const esbuild = require("esbuild");

const { updateDataFile } = require("../src/dataFile.js");

const REPO = path.resolve(__dirname, "..");
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const IMAGE = `![shot](data:image/png;base64,${PNG})`;

const todo = (id, text, extra = {}) => ({
  id,
  text,
  done: false,
  createdAt: 1,
  groupId: "",
  sortOrder: 0,
  ...extra,
});
const note = (id, content) => ({
  id,
  content,
  createdAt: 1,
  updatedAt: 1,
  sortOrder: 0,
});
const state = ({ todos = [], groups = [], notes = [] } = {}) => ({
  todos,
  groups,
  notes,
  schemaVersion: 3,
});

function setup(t, initial = state()) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mydevnotes-reliability-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const file = path.join(home, ".mydevnotes", "data.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(workspace);
  fs.writeFileSync(file, JSON.stringify({ [workspace]: initial }));
  return {
    root,
    home,
    workspace,
    file,
    raw: () => fs.readFileSync(file, "utf-8"),
    saved: () => JSON.parse(fs.readFileSync(file, "utf-8"))[workspace],
  };
}

async function connect(t, env, { listRoots, timeZone } = {}) {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    listRoots ? { capabilities: { roots: {} } } : {},
  );
  if (listRoots) client.setRequestHandler(ListRootsRequestSchema, listRoots);
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO, "mcp-server.js")],
      cwd: env.workspace,
      env: {
        ...process.env,
        HOME: env.home,
        USERPROFILE: env.home,
        ...(timeZone ? { TZ: timeZone } : {}),
      },
      stderr: "ignore",
    }),
  );
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: result.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join("\n"),
    };
  };
  return { client, call };
}

function createStorage(env) {
  const outfile = path.join(env.root, "StorageService.js");
  esbuild.buildSync({
    entryPoints: [path.join(REPO, "src", "StorageService.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["vscode"],
    outfile,
  });
  const load = Module._load;
  const { HOME, USERPROFILE } = process.env;
  Module._load = (request, ...rest) =>
    request === "vscode" ? {} : load(request, ...rest);
  process.env.HOME = process.env.USERPROFILE = env.home;
  let StorageService;
  try {
    ({ StorageService } = require(outfile));
  } finally {
    Module._load = load;
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const memento = () => {
    const values = new Map();
    return {
      get: (key) => values.get(key),
      update: (key, value) => values.set(key, value),
    };
  };
  const errors = [];
  const storage = new StorageService(memento(), memento(), (error) =>
    errors.push(error.message),
  );
  return { storage, errors };
}

const texts = (items) => items.map((item) => item.text);

test("a damaged data file is reported and never overwritten", async (t) => {
  const env = setup(t);
  const { storage, errors } = createStorage(env);
  storage.setWorkspacePath(env.workspace);
  assert.deepEqual(errors, []);
  const { call } = await connect(t, env);

  for (const damaged of ['{"/other/project": {"todos": [', "", "[]"]) {
    fs.writeFileSync(env.file, damaged);
    for (const [name, args] of [
      ["list_todos", {}],
      ["add_todo", { items: [{ text: "new" }] }],
    ]) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.text, /damaged/);
    }
    errors.length = 0;
    storage.addTodo("project", "from sidebar", "");
    assert.equal(storage.addNote("project", "from sidebar"), undefined);
    storage.cleanupExpiredArchive();
    assert.match(errors[0], /damaged/);
    assert.equal(env.raw(), damaged);
  }
});

test("a malformed project entry is reported and never overwritten", async (t) => {
  const env = setup(t, { todos: "oops", groups: [] });
  const before = env.raw();
  const { call } = await connect(t, env);
  const result = await call("add_note", { content: "new" });
  assert.equal(result.isError, true);
  assert.match(result.text, /malformed/);
  assert.equal(env.raw(), before);
});

test("the previous version is kept as a backup and offered for recovery", async (t) => {
  const env = setup(t, state({ todos: [todo("a", "original")] }));
  const { call } = await connect(t, env);
  await call("delete_todo", { items: [{ id: "a" }] });
  const backup = () => JSON.parse(fs.readFileSync(`${env.file}.bak`, "utf-8"));
  assert.deepEqual(texts(backup()[env.workspace].todos), ["original"]);

  // A failed change must not replace the backup.
  await call("delete_todo", { items: [{ id: "a" }] });
  assert.deepEqual(texts(backup()[env.workspace].todos), ["original"]);

  fs.writeFileSync(env.file, "{");
  assert.match((await call("list_todos")).text, /data\.json\.bak/);
});

test("the sidebar keeps agent changes it has not loaded yet", async (t) => {
  const env = setup(
    t,
    state({
      todos: [todo("a", "original")],
      groups: [{ id: "g", name: "Work", sortOrder: 0, collapsed: false }],
    }),
  );
  const { storage, errors } = createStorage(env);
  storage.setWorkspacePath(env.workspace);
  const { call } = await connect(t, env);

  await call("add_todo", { items: [{ text: "from agent" }] });
  await call("delete_group", { name: "Work" });
  storage.addTodo("project", "from sidebar", "g");
  assert.deepEqual(texts(env.saved().todos), [
    "original",
    "from agent",
    "from sidebar",
  ]);
  // The sidebar still showed the deleted group, so the TODO must stay visible.
  assert.equal(env.saved().todos[2].groupId, "");

  // Our own write needs no refresh; an agent's change right after it does.
  assert.equal(storage.loadFromFile(), false);
  await call("add_note", { content: "agent note" });
  assert.equal(storage.loadFromFile(), true);
  assert.equal(storage.getWebviewState("project").notes.length, 1);
  assert.deepEqual(errors, []);
});

test("concurrent processes do not lose each other's changes", async (t) => {
  const env = setup(t);
  const script = `
    const { updateDataFile } = require(${JSON.stringify(path.join(REPO, "src", "dataFile.js"))});
    const [file, key, name] = process.argv.slice(1);
    for (let i = 0; i < 25; i++) {
      updateDataFile(file, (data) => { data[key].todos.push(name + i); });
    }`;
  const codes = await Promise.all(
    ["a", "b", "c", "d"].map(
      (name) =>
        new Promise((resolve, reject) => {
          spawn(
            process.execPath,
            ["-e", script, env.file, env.workspace, name],
            {
              stdio: "inherit",
            },
          )
            .on("error", reject)
            .on("exit", resolve);
        }),
    ),
  );
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.equal(new Set(env.saved().todos).size, 100);
  assert.deepEqual(fs.readdirSync(path.dirname(env.file)).sort(), [
    "data.json",
    "data.json.bak",
  ]);
});

test("live locks are respected and abandoned locks are cleared", (t) => {
  const env = setup(t);
  const lock = `${env.file}.lock`;
  const before = env.raw();
  const change = (data) => {
    data[env.workspace].todos.push("saved");
  };
  const holder = (pid) => JSON.stringify({ pid, host: os.hostname() });

  fs.writeFileSync(lock, holder(process.pid));
  assert.throws(() => updateDataFile(env.file, change), /locked/);
  assert.equal(env.raw(), before);
  assert.equal(fs.readFileSync(lock, "utf-8"), holder(process.pid));

  // Same live pid, but far too old (e.g. the pid was reused after a crash).
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  updateDataFile(env.file, change);

  // Fresh, but its process no longer exists.
  fs.writeFileSync(lock, holder(2 ** 30));
  updateDataFile(env.file, change);
  assert.deepEqual(env.saved().todos, ["saved", "saved"]);
  assert.equal(fs.existsSync(lock), false);
});

test("a process that lost its lock does not save over newer data", (t) => {
  const env = setup(t);
  const lock = `${env.file}.lock`;
  const before = env.raw();
  assert.throws(
    () =>
      updateDataFile(env.file, (data) => {
        data[env.workspace].todos.push("stale");
        fs.writeFileSync(lock, "another process");
      }),
    /lost its lock/,
  );
  assert.equal(env.raw(), before);
  assert.equal(fs.readFileSync(lock, "utf-8"), "another process");
  assert.deepEqual(fs.readdirSync(path.dirname(env.file)).sort(), [
    "data.json",
    "data.json.lock",
  ]);
});

test("a failed change saves nothing, even if a snooze has expired", async (t) => {
  const env = setup(
    t,
    state({ todos: [todo("a", "woken", { snoozedUntil: 5 })] }),
  );
  const before = env.raw();
  const { call } = await connect(t, env);
  await call("delete_note", { items: [{ id: "missing" }] });
  assert.equal(env.raw(), before);
  assert.equal(fs.existsSync(`${env.file}.bak`), false);
});

test("deleting removes only the matched item when ids are missing", async (t) => {
  const env = setup(
    t,
    state({
      todos: [todo(undefined, "first"), todo(undefined, "second")],
      notes: [note(undefined, "first"), note(undefined, "second")],
    }),
  );
  const { call } = await connect(t, env);
  await call("delete_todo", { items: [{ text_match: "first" }] });
  await call("delete_note", { items: [{ content_match: "first" }] });
  assert.deepEqual(texts(env.saved().todos), ["second"]);
  assert.equal(env.saved().notes.length, 1);
});

test("sidebar completion follows what the user saw, not a stale toggle", async (t) => {
  const env = setup(
    t,
    state({
      todos: [
        todo("active", "active"),
        todo("done", "done", { done: true, completedAt: Date.now() }),
      ],
    }),
  );
  const { storage } = createStorage(env);
  storage.setWorkspacePath(env.workspace);
  const { call } = await connect(t, env);
  await call("complete_todo", { items: [{ id: "active" }] });
  await call("uncomplete_todo", { items: [{ id: "done" }] });

  // The sidebar has not refreshed: the user completes one and restores one.
  storage.restoreTodo("project", "done");
  assert.equal(env.saved().todos[1].done, false);
  storage.loadFromFile();
  storage.toggleTodo("project", "active");
  assert.equal(env.saved().todos[0].done, false);
  await call("complete_todo", { items: [{ id: "active" }] });
  storage.toggleTodo("project", "active");
  assert.equal(env.saved().todos[0].done, true);
});

test("importing an old project file keeps newer items", (t) => {
  const env = setup(
    t,
    state({ todos: [todo("a", "newer text"), todo("b", "newer")] }),
  );
  const { storage } = createStorage(env);
  storage.setWorkspacePath(env.workspace);
  const oldFile = path.join(env.root, "old.json");
  const old = JSON.stringify({
    todos: [todo("a", "old text"), todo("c", "old")],
    groups: [],
  });

  fs.writeFileSync(oldFile, old);
  assert.equal(storage.importOldFile(oldFile), true);
  assert.deepEqual(texts(env.saved().todos), ["newer text", "newer", "old"]);
  assert.equal(fs.existsSync(oldFile), false);

  // If it can't be saved, the old file is the only copy and must stay.
  fs.writeFileSync(oldFile, old);
  fs.writeFileSync(env.file, "{");
  assert.equal(storage.importOldFile(oldFile), false);
  assert.equal(fs.existsSync(oldFile), true);
});

test("literal backslash-n survives adding, reading and editing notes", async (t) => {
  const content = 'path C:\\new\nprintf("\\n")';
  const env = setup(t, state({ notes: [note("n", content)] }));
  const { call } = await connect(t, env);
  const read = (await call("get_note", { items: [{ id: "n" }] })).text;
  const body = read.slice(read.indexOf("]:\n") + 3);
  await call("edit_note", { items: [{ id: "n", new_content: body }] });
  await call("add_note", { content });
  assert.deepEqual(
    env.saved().notes.map((item) => item.content),
    [content, content],
  );
});

test("a slow workspace reply fails safely and is retried", async (t) => {
  const env = setup(t, state({ todos: [todo("w", "wrong project")] }));
  const project = path.join(env.root, "real");
  updateDataFile(env.file, (data) => {
    data[project] = state({ todos: [todo("r", "right project")] });
  });
  const before = env.raw();
  let calls = 0;
  const { call } = await connect(t, env, {
    listRoots: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => setTimeout(resolve, 5500));
      }
      return { roots: [{ uri: `file://${project}` }] };
    },
  });

  const first = await call("add_todo", { items: [{ text: "misplaced" }] });
  assert.equal(first.isError, true);
  assert.match(first.text, /did not report its workspace in time/);
  assert.equal(env.raw(), before);

  const second = await call("list_todos");
  assert.match(second.text, /right project/);
  assert.doesNotMatch(second.text, /wrong project/);
  assert.equal(calls, 2);
});

test("ambiguous matches change nothing and list the candidates", async (t) => {
  const env = setup(
    t,
    state({
      todos: [
        todo("a", "Fix login page"),
        todo("b", "Fix login page on Safari"),
        todo("c", `Unrelated ${IMAGE}`),
      ],
      notes: [note("n1", "Login notes"), note("n2", "More login notes")],
    }),
  );
  const { call } = await connect(t, env);
  const before = env.raw();

  const deleted = await call("delete_todo", {
    items: [{ text_match: "login" }],
  });
  assert.equal(deleted.isError, true);
  assert.match(deleted.text, /matches 2 items/);
  assert.match(deleted.text, /\(id: a\)[^]*\(id: b\)/);
  const deletedNote = await call("delete_note", {
    items: [{ content_match: "login" }],
  });
  assert.equal(deletedNote.isError, true);
  const empty = await call("delete_todo", { items: [{}] });
  assert.match(empty.text, /Provide an id or text_match/);
  // Base64 image data is not text the user or agent can see.
  const base64 = await call("delete_todo", {
    items: [{ text_match: PNG.slice(0, 12) }],
  });
  assert.equal(base64.isError, true);
  assert.equal(env.raw(), before);

  // An exact match is not ambiguous even if other items contain it.
  await call("delete_todo", { items: [{ text_match: "fix login page" }] });
  assert.deepEqual(
    env.saved().todos.map((item) => item.id),
    ["b", "c"],
  );
});

test("total failures are errors and partial failures are summarized", async (t) => {
  const env = setup(t, state({ todos: [todo("a", "one")] }));
  const { call } = await connect(t, env);
  const missing = { id: "missing" };
  for (const [name, extra] of [
    ["complete_todo"],
    ["uncomplete_todo"],
    ["delete_todo"],
    ["unsnooze_todo"],
    ["move_todo"],
    ["edit_todo", { new_text: "x" }],
    ["delete_note"],
    ["edit_note", { new_content: "x" }],
  ]) {
    const result = await call(name, { items: [{ ...missing, ...extra }] });
    assert.equal(result.isError, true, name);
  }
  const partial = await call("complete_todo", {
    items: [missing, { id: "a" }],
  });
  assert.equal(partial.isError, false);
  assert.match(partial.text, /^Project: .*\n1 of 2 items failed\./);
  assert.equal(env.saved().todos[0].done, true);
});

test("every tool is annotated as read-only, additive or destructive", async (t) => {
  const { client } = await connect(t, setup(t));
  const { tools } = await client.listTools();
  const names = (predicate) =>
    tools
      .filter(({ annotations }) => predicate(annotations))
      .map(({ name }) => name)
      .sort();
  assert.equal(tools.length, 24);
  assert.deepEqual(
    names((hints) => hints.readOnlyHint),
    [
      "get_current_task",
      "get_note",
      "list_completed_todos",
      "list_groups",
      "list_notes",
      "list_todos",
      "search",
    ],
  );
  assert.deepEqual(
    names((hints) => hints.destructiveHint),
    [
      "delete_group",
      "delete_note",
      "delete_todo",
      "edit_note",
      "edit_todo",
      "replace_in_note",
    ],
  );
  assert.deepEqual(
    names((hints) => !hints.readOnlyHint && hints.destructiveHint !== false),
    names((hints) => hints.destructiveHint),
  );
});

test("adding returns usable ids and rejects blank text", async (t) => {
  const env = setup(t, state({ notes: [note("n", "keep me")] }));
  const { call } = await connect(t, env);
  const added = await call("add_todo", {
    items: [{ text: "hello" }, { text: "  " }],
  });
  const id = added.text.match(/\(id: (\w+)\)/)[1];
  assert.equal(
    (await call("complete_todo", { items: [{ id }] })).isError,
    false,
  );
  assert.equal(env.saved().todos.length, 1);

  const before = env.raw();
  for (const [name, args] of [
    ["add_note", { content: "\n" }],
    ["add_group", { name: " " }],
    ["edit_todo", { items: [{ id, new_text: "" }] }],
    ["edit_note", { items: [{ id: "n", new_content: " " }] }],
  ]) {
    assert.equal((await call(name, args)).isError, true, name);
  }
  assert.equal(env.raw(), before);
});

test("an unknown group is an error that names the available groups", async (t) => {
  const env = setup(
    t,
    state({
      todos: [todo("a", "unrelated")],
      groups: [{ id: "g", name: "Work", sortOrder: 0, collapsed: false }],
    }),
  );
  const { call } = await connect(t, env);
  const result = await call("list_todos", { group_name: "nope" });
  assert.equal(result.isError, true);
  assert.match(result.text, /Available groups: "Work"/);
  assert.doesNotMatch(result.text, /unrelated/);
});

test("broken image references are rejected or flagged", async (t) => {
  const literal = "Use ![alt](attachment:img-7) syntax";
  const env = setup(
    t,
    state({ notes: [note("n", `See ${IMAGE}`), note("doc", literal)] }),
  );
  const { call } = await connect(t, env);
  const before = env.raw();
  const result = await call("edit_note", {
    items: [{ id: "n", new_content: "See ![shot](attachment:img-9)" }],
  });
  assert.equal(result.isError, true);
  assert.match(result.text, /no embedded image img-9/);
  assert.equal(env.raw(), before);

  // Text that already contained a literal reference stays editable.
  await call("edit_note", {
    items: [{ id: "doc", new_content: `${literal}!` }],
  });
  assert.equal(env.saved().notes[1].content, `${literal}!`);

  const added = await call("add_note", {
    content: "![shot](attachment:img-1)",
  });
  assert.match(added.text, /WARNING: img-1 will not display/);
});

test("append_to_note adds to the end and keeps the rest", async (t) => {
  const env = setup(t, state({ notes: [note("n", `Intro ${IMAGE}`)] }));
  const { call } = await connect(t, env);
  const result = await call("append_to_note", {
    id: "n",
    text: "C:\\new again ![shot](attachment:img-1)\n",
  });
  assert.equal(result.isError, false);
  await call("append_to_note", { content_match: "intro", text: "last" });
  const [saved] = env.saved().notes;
  assert.equal(saved.content, `Intro ${IMAGE}\nC:\\new again ${IMAGE}\nlast`);
  assert.ok(saved.updatedAt > 1);

  const before = env.raw();
  for (const args of [
    { id: "n", text: " \n" },
    { id: "n", text: "![x](attachment:img-9)" },
    { id: "missing", text: "x" },
    { text: "x" },
  ]) {
    assert.equal((await call("append_to_note", args)).isError, true);
  }
  assert.equal(env.raw(), before);
});

test("replace_in_note changes one unique passage", async (t) => {
  const second = IMAGE.replace("shot", "second");
  const content = `# Plan\ncost: $5\nsame\nsame\n${IMAGE} middle ${second} end`;
  const env = setup(t, state({ notes: [note("n", content)] }));
  const { call } = await connect(t, env);
  const replace = (old_text, new_text) =>
    call("replace_in_note", { id: "n", old_text, new_text });

  const before = env.raw();
  for (const [oldText, newText, message] of [
    ["same", "x", /more than once/],
    ["# plan", "x", /not found/],
    // Base64 data is stored text, but not text an agent can see.
    [PNG.slice(0, 12), "x", /not found/],
    ["attachment:img-1", "x", /cuts through an image/],
    ["middle", "![x](attachment:img-9)", /no embedded image img-9/],
    ["", "x", /old_text is empty/],
  ]) {
    const result = await replace(oldText, newText);
    assert.equal(result.isError, true, oldText);
    assert.match(result.text, message);
  }
  assert.equal(env.raw(), before);

  // Text before, between and after images maps to the right stored position,
  // and replacement patterns such as $& are literal.
  await replace("cost: $5\nsame\nsame", "cost: $& $1");
  await replace(" middle ", " between ");
  const kept = await replace(" end", "");
  assert.doesNotMatch(kept.text, /images changed/);
  assert.equal(
    env.saved().notes[0].content,
    `# Plan\ncost: $& $1\n${IMAGE} between ${second}`,
  );

  const removed = await replace("![shot](attachment:img-1) between ", "");
  assert.match(removed.text, /images changed/);
  assert.equal(env.saved().notes[0].content, `# Plan\ncost: $& $1\n${second}`);
});

test("replace_in_note will not leave a blank note", async (t) => {
  const env = setup(t, state({ notes: [note("n", "all of it")] }));
  const { call } = await connect(t, env);
  const result = await call("replace_in_note", {
    id: "n",
    old_text: "all of it",
    new_text: "",
  });
  assert.equal(result.isError, true);
  assert.equal(env.saved().notes[0].content, "all of it");
});

test("search covers notes and TODOs in both scopes", async (t) => {
  const env = setup(
    t,
    state({
      todos: [
        todo("active", "Rotate the deploy key", { createdAt: 30 }),
        todo("done", "deploy   KEY audit", { done: true, completedAt: 50 }),
        todo("snoozed", "key for deploy", { snoozedUntil: 4e12 }),
        todo("other", "deploy only"),
      ],
      notes: [
        note("n", `${"filler ".repeat(40)}the deploy key lives here ${IMAGE}`),
      ],
    }),
  );
  updateDataFile(env.file, (data) => {
    data["::global::"] = state({ notes: [note("g", "Global deploy key")] });
    data["/another/project"] = state({ notes: [note("x", "deploy key")] });
  });
  const before = env.raw();
  const { call } = await connect(t, env);
  const ids = (text) =>
    [...text.matchAll(/\(id: ([\w-]+)\)/g)].map(([, id]) => id);

  const all = await call("search", { query: " Deploy key " });
  // Phrases first, newest first; then items with the words in another order.
  assert.deepEqual(ids(all.text), ["done", "active", "n", "g", "snoozed"]);
  assert.match(
    all.text,
    /^Project: workspace \(.*\) and global scope\n5 match/,
  );
  assert.match(all.text, /\[project completed TODO\] deploy KEY audit/);
  assert.match(all.text, /\[project snoozed TODO\]/);
  assert.match(all.text, /\[project note\] \.\.\..*the deploy key lives here/);
  assert.match(all.text, /\[global note\]/);

  const search = async (args) =>
    ids((await call("search", { query: "deploy key", ...args })).text);
  assert.deepEqual(await search({ scope: "global" }), ["g"]);
  assert.deepEqual(await search({ type: "note" }), ["n", "g"]);
  assert.deepEqual(await search({ scope: "project", type: "todo" }), [
    "done",
    "active",
    "snoozed",
  ]);
  const limited = await call("search", { query: "deploy key", limit: 2 });
  assert.match(limited.text, /Showing 2 of 5 matches/);
  assert.equal(ids(limited.text).length, 2);

  // Alt text is searchable; image data and reference syntax are not.
  assert.deepEqual(await search({ query: "shot" }), ["n"]);
  for (const query of [PNG.slice(0, 12), "attachment"]) {
    const none = await call("search", { query });
    assert.match(none.text, /No matches/);
    assert.equal(none.isError, false);
  }
  assert.equal((await call("search", { query: " " })).isError, true);
  assert.equal(env.raw(), before);
});

test("results name the project and show local dates", async (t) => {
  // 11pm UTC on 1 March is already 2 March in Brisbane.
  const created = Date.parse("2026-03-01T23:00:00Z");
  const later = Date.parse("2026-04-05T00:00:00Z");
  const env = setup(
    t,
    state({
      todos: [
        todo("a", "open", { createdAt: created }),
        todo("b", "closed", {
          createdAt: created,
          done: true,
          completedAt: later,
        }),
        todo("c", "undated", { createdAt: undefined }),
      ],
      notes: [{ ...note("n", "text"), createdAt: created, updatedAt: later }],
    }),
  );
  const { call } = await connect(t, env, { timeZone: "Australia/Brisbane" });
  await call("set_current_task", { id: "a" });
  const header = `Project: workspace (${env.workspace})\n`;
  const noteDates = "(id: n) [created 2026-03-02, updated 2026-04-05]";
  for (const [name, args, expected] of [
    ["list_todos", {}, "(id: a) [created 2026-03-02]"],
    [
      "list_completed_todos",
      {},
      "(id: b) [created 2026-03-02, completed 2026-04-05]",
    ],
    ["get_current_task", {}, "(id: a) [created 2026-03-02]"],
    ["list_notes", {}, noteDates],
    ["get_note", { items: [{ id: "n" }] }, noteDates],
    ["list_groups", {}, "No groups"],
    ["add_todo", { items: [{ text: "new" }] }, "Added"],
    ["delete_note", { items: [{ id: "missing" }] }, "FAIL"],
  ]) {
    const { text } = await call(name, args);
    assert.ok(text.startsWith(header), `${name}: ${text}`);
    assert.ok(text.includes(expected), `${name}: ${text}`);
  }
  assert.match((await call("list_todos")).text, /undated \(id: c\)$/m);
  assert.match(
    (await call("list_notes", { scope: "global" })).text,
    /^Global scope\n/,
  );
});

test("snoozing to a plain date wakes at local midnight", async (t) => {
  const env = setup(t, state({ todos: [todo("a", "later")] }));
  const { call } = await connect(t, env, { timeZone: "Australia/Brisbane" });
  await call("snooze_todo", { until: "2099-01-02", items: [{ id: "a" }] });
  assert.equal(
    env.saved().todos[0].snoozedUntil,
    Date.parse("2099-01-02T00:00:00+10:00"),
  );
  const past = await call("snooze_todo", {
    until: "2001-01-01",
    items: [{ id: "a" }],
  });
  assert.equal(past.isError, true);
});
