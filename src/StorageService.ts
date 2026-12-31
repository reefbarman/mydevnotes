import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import {
  AppState,
  NoteItem,
  Scope,
  TodoGroup,
  TodoItem,
  WebviewState,
} from "./types";

import { getScopeState, readDataFile, updateDataFile } from "./dataFile";

const STORAGE_KEY = "mydevnotes.state";
const OLD_STORAGE_KEY = "mytodos.state";
const GLOBAL_STORAGE_KEY = "mydevnotes.globalState";
const ARCHIVE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CURRENT_SCHEMA_VERSION = 3;
const GLOBAL_SCOPE_KEY = "::global::";
const GLOBAL_DIR = path.join(os.homedir(), ".mydevnotes");
const GLOBAL_FILE = path.join(GLOBAL_DIR, "data.json");

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 9);
}

function nextTodoSortOrder(todos: TodoItem[], groupId: string): number {
  return (
    todos
      .filter(
        (todo) => todo.groupId === groupId && !todo.done && !todo.snoozedUntil,
      )
      .reduce((max, todo) => Math.max(max, todo.sortOrder), -1) + 1
  );
}

/** Fall back to ungrouped if another process has since deleted the group. */
function existingGroupId(state: AppState, groupId: string): string {
  return state.groups.some((group) => group.id === groupId) ? groupId : "";
}

function emptyState(): AppState {
  return {
    todos: [],
    groups: [],
    notes: [],
    schemaVersion: CURRENT_SCHEMA_VERSION,
  };
}

function isAppState(value: unknown): value is AppState {
  const state = value as AppState | undefined;
  return !!state && Array.isArray(state.todos) && Array.isArray(state.groups);
}

export class StorageService {
  private workspacePath: string | undefined;

  constructor(
    private readonly workspaceState: vscode.Memento,
    private readonly globalState: vscode.Memento,
    private readonly onError: (error: Error) => void = () => {},
  ) {
    // Migrate from old memento key if needed
    const existing = this.workspaceState.get<AppState>(STORAGE_KEY);
    if (!existing) {
      const old = this.workspaceState.get<AppState>(OLD_STORAGE_KEY);
      if (old) {
        this.workspaceState.update(STORAGE_KEY, this.migrateState(old));
      }
    }
  }

  /** Set the workspace path — used as key in the global data file */
  setWorkspacePath(workspacePath: string): void {
    this.workspacePath = workspacePath;
    this.loadFromFile();
    // Add this project to the file if it is missing. Existing entries, and the
    // global scope, are file-authoritative and never replaced on activation.
    this.mutate("project", () => {});
  }

  /** The path to the global data file (for file watcher setup) */
  get globalFilePath(): string {
    return GLOBAL_FILE;
  }

  /**
   * Refresh cached state from the data file (called when another process
   * changes it). Returns true if anything actually changed.
   */
  loadFromFile(): boolean {
    if (!this.workspacePath) {
      return false;
    }
    try {
      const data = readDataFile(GLOBAL_FILE);
      const projectChanged = this.refreshCache(data, "project");
      const globalChanged = this.refreshCache(data, "global");
      return projectChanged || globalChanged;
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  /** Import data from old .vscode/.mytodos.json file */
  importOldFile(oldFilePath: string): boolean {
    try {
      if (!fs.existsSync(oldFilePath)) {
        return false;
      }
      const data = fs.readFileSync(oldFilePath, "utf-8");
      const state = JSON.parse(data) as AppState;
      if (isAppState(state)) {
        const imported = this.mutate("project", (current) => {
          // Merge, as newer items may already be stored for this project.
          const addMissing = <T extends { id: string }>(
            items: T[],
            imported: T[] = [],
          ) => {
            const ids = new Set(items.map((item) => item.id));
            items.push(...imported.filter((item) => !ids.has(item.id)));
          };
          addMissing(current.todos, state.todos);
          addMissing(current.groups, state.groups);
          addMissing(current.notes, state.notes);
          current.currentTaskId ??= state.currentTaskId;
        });
        if (!imported) {
          return false;
        }
        // Delete the old file only once its contents are safely stored
        fs.unlinkSync(oldFilePath);
        return true;
      }
    } catch {
      // Ignore errors
    }
    return false;
  }

  private refreshCache(data: Record<string, AppState>, scope: Scope): boolean {
    const key = this.fileKeyForScope(scope);
    const state = key ? getScopeState(data, key) : undefined;
    if (!state) {
      return false;
    }
    const migrated = this.migrateState(state, scope);
    const changed =
      JSON.stringify(migrated) !== JSON.stringify(this.getState(scope));
    this.updateCache(scope, migrated);
    return changed;
  }

  private updateCache(scope: Scope, state: AppState): void {
    if (scope === "global") {
      this.globalState.update(GLOBAL_STORAGE_KEY, state);
    } else {
      this.workspaceState.update(STORAGE_KEY, state);
    }
  }

  private reportError(error: unknown): void {
    this.onError(error instanceof Error ? error : new Error(String(error)));
  }

  private migrateState(state: AppState, scope: Scope = "project"): AppState {
    state.notes = state.notes || [];
    state.schemaVersion = CURRENT_SCHEMA_VERSION;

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
          todo.id === state.currentTaskId && !todo.done && !todo.snoozedUntil,
      )
    ) {
      state.currentTaskId = undefined;
    }

    return state;
  }

  private getState(scope: Scope): AppState {
    const state =
      scope === "global"
        ? this.globalState.get<AppState>(GLOBAL_STORAGE_KEY)
        : this.workspaceState.get<AppState>(STORAGE_KEY);
    if (!state) {
      return emptyState();
    }
    return this.migrateState(state, scope);
  }

  /**
   * Apply a change to the latest saved state, never to the cached copy, so
   * changes made by agents or other windows survive. `change` returns false
   * when there is nothing to do. Returns false if the change could not be saved.
   */
  private mutate(
    scope: Scope,
    change: (state: AppState) => boolean | void,
  ): boolean {
    // Used only when the scope has never been written to the data file.
    const cachedCopy = (): AppState =>
      JSON.parse(JSON.stringify(this.getState(scope)));
    try {
      const key = this.fileKeyForScope(scope);
      if (!key) {
        const state = cachedCopy();
        if (change(state) !== false) {
          this.updateCache(scope, this.migrateState(state, scope));
        }
        return true;
      }
      const saved = updateDataFile(GLOBAL_FILE, (data) => {
        const state = this.migrateState(
          getScopeState(data, key) ?? cachedCopy(),
          scope,
        );
        if (change(state) !== false) {
          data[key] = this.migrateState(state, scope);
        }
        return state;
      });
      this.updateCache(scope, saved);
      return true;
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  private fileKeyForScope(scope: Scope): string | undefined {
    if (scope === "global") {
      return GLOBAL_SCOPE_KEY;
    }
    return this.workspacePath;
  }

  getWebviewState(scope: Scope): WebviewState {
    const state = this.getState(scope);
    const now = Date.now();
    const activeTodos = state.todos
      .filter((t) => !t.done && (!t.snoozedUntil || t.snoozedUntil <= now))
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const snoozedTodos = state.todos
      .filter((t) => !t.done && !!t.snoozedUntil && t.snoozedUntil > now)
      .sort((a, b) => (a.snoozedUntil || 0) - (b.snoozedUntil || 0));
    const archivedTodos = state.todos
      .filter(
        (t) =>
          t.done && t.completedAt && now - t.completedAt < ARCHIVE_EXPIRY_MS,
      )
      .sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));
    const groups = [...state.groups].sort((a, b) => a.sortOrder - b.sortOrder);
    const notes = [...(state.notes || [])].sort(
      (a, b) => a.sortOrder - b.sortOrder,
    );
    return {
      scope,
      activeTodos,
      snoozedTodos,
      archivedTodos,
      groups,
      notes,
      currentTaskId: scope === "project" ? state.currentTaskId : undefined,
    };
  }

  getCurrentTask(): TodoItem | undefined {
    const state = this.getState("project");
    if (!state.currentTaskId) {
      return undefined;
    }
    return state.todos.find(
      (todo) =>
        todo.id === state.currentTaskId &&
        !todo.done &&
        (!todo.snoozedUntil || todo.snoozedUntil <= Date.now()),
    );
  }

  getNextWakeTime(): number | undefined {
    const now = Date.now();
    const wakeTimes = (["project", "global"] as Scope[])
      .flatMap((scope) => this.getState(scope).todos)
      .map((todo) => todo.snoozedUntil)
      .filter((time): time is number => !!time && time > now)
      .sort((a, b) => a - b);
    return wakeTimes[0];
  }

  // ---- TODO operations ----

  addTodo(scope: Scope, text: string, requestedGroupId: string): void {
    this.mutate(scope, (state) => {
      const groupId = existingGroupId(state, requestedGroupId);
      const newTodo: TodoItem = {
        id: generateId(),
        text,
        done: false,
        createdAt: Date.now(),
        groupId,
        sortOrder: nextTodoSortOrder(state.todos, groupId),
      };
      state.todos.push(newTodo);
    });
  }

  toggleTodo(scope: Scope, id: string): void {
    // The user is toggling what they can see, which is the cached state.
    const shown = this.getState(scope).todos.find((t) => t.id === id);
    this.setTodoDone(scope, id, !shown?.done);
  }

  private setTodoDone(scope: Scope, id: string, done: boolean): void {
    this.mutate(scope, (state) => {
      const todo = state.todos.find((t) => t.id === id);
      // An agent may already have made the same change.
      if (!todo || todo.done === done) {
        return false;
      }
      todo.done = done;
      if (todo.done) {
        todo.completedAt = Date.now();
        todo.snoozedUntil = undefined;
        if (scope === "project" && state.currentTaskId === id) {
          state.currentTaskId = undefined;
        }
      } else {
        todo.completedAt = undefined;
        const todosInGroup = state.todos.filter(
          (t) =>
            t.groupId === todo.groupId &&
            !t.done &&
            !t.snoozedUntil &&
            t.id !== todo.id,
        );
        todo.sortOrder = todosInGroup.length;
      }
    });
  }

  deleteTodo(scope: Scope, id: string): void {
    this.mutate(scope, (state) => {
      state.todos = state.todos.filter((t) => t.id !== id);
      if (scope === "project" && state.currentTaskId === id) {
        state.currentTaskId = undefined;
      }
    });
  }

  editTodo(scope: Scope, id: string, text: string): void {
    this.mutate(scope, (state) => {
      const todo = state.todos.find((t) => t.id === id);
      if (!todo) {
        return false;
      }
      todo.text = text;
    });
  }

  reorderTodo(
    scope: Scope,
    id: string,
    requestedGroupId: string,
    newSortOrder: number,
  ): void {
    this.mutate(scope, (state) => {
      const newGroupId = existingGroupId(state, requestedGroupId);
      const todo = state.todos.find((t) => t.id === id);
      if (!todo) {
        return false;
      }

      const oldGroupId = todo.groupId;
      todo.groupId = newGroupId;

      // Renumber target group
      const targetGroupTodos = state.todos
        .filter(
          (t) =>
            t.groupId === newGroupId &&
            !t.done &&
            !t.snoozedUntil &&
            t.id !== id,
        )
        .sort((a, b) => a.sortOrder - b.sortOrder);
      targetGroupTodos.splice(newSortOrder, 0, todo);
      targetGroupTodos.forEach((t, i) => {
        t.sortOrder = i;
      });

      // Renumber source group if moved between groups
      if (oldGroupId !== newGroupId) {
        const sourceGroupTodos = state.todos
          .filter((t) => t.groupId === oldGroupId && !t.done && !t.snoozedUntil)
          .sort((a, b) => a.sortOrder - b.sortOrder);
        sourceGroupTodos.forEach((t, i) => {
          t.sortOrder = i;
        });
      }
    });
  }

  snoozeTodo(scope: Scope, id: string, until: number): void {
    if (until <= Date.now()) {
      return;
    }
    this.mutate(scope, (state) => {
      const todo = state.todos.find((t) => t.id === id && !t.done);
      if (!todo) {
        return false;
      }
      todo.snoozedUntil = until;
      if (scope === "project" && state.currentTaskId === id) {
        state.currentTaskId = undefined;
      }
      this.renumberGroup(state, todo.groupId);
    });
  }

  unsnoozeTodo(scope: Scope, id: string): void {
    this.mutate(scope, (state) => {
      const todo = state.todos.find((t) => t.id === id && !t.done);
      if (!todo) {
        return false;
      }
      todo.snoozedUntil = undefined;
      const todosInGroup = state.todos.filter(
        (t) =>
          t.groupId === todo.groupId &&
          !t.done &&
          !t.snoozedUntil &&
          t.id !== id,
      );
      todo.sortOrder = todosInGroup.length;
    });
  }

  setCurrentTask(id: string | null): void {
    this.mutate("project", (state) => {
      if (!id) {
        state.currentTaskId = undefined;
        return;
      }
      const todo = state.todos.find(
        (t) =>
          t.id === id &&
          !t.done &&
          (!t.snoozedUntil || t.snoozedUntil <= Date.now()),
      );
      if (!todo) {
        return false;
      }
      state.currentTaskId = id;
    });
  }

  private renumberGroup(state: AppState, groupId: string): void {
    state.todos
      .filter((t) => t.groupId === groupId && !t.done && !t.snoozedUntil)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .forEach((t, i) => {
        t.sortOrder = i;
      });
  }

  // ---- Group operations ----

  addGroup(scope: Scope, name: string): void {
    this.mutate(scope, (state) => {
      const newGroup: TodoGroup = {
        id: generateId(),
        name,
        sortOrder: state.groups.length,
        collapsed: false,
      };
      state.groups.push(newGroup);
    });
  }

  renameGroup(scope: Scope, id: string, name: string): void {
    this.mutate(scope, (state) => {
      const group = state.groups.find((g) => g.id === id);
      if (!group) {
        return false;
      }
      group.name = name;
    });
  }

  deleteGroup(scope: Scope, id: string): void {
    this.mutate(scope, (state) => {
      // Move todos from deleted group to ungrouped
      state.todos.forEach((t) => {
        if (t.groupId === id) {
          t.groupId = "";
        }
      });
      state.groups = state.groups.filter((g) => g.id !== id);
      state.groups
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .forEach((g, i) => {
          g.sortOrder = i;
        });
    });
  }

  reorderGroup(scope: Scope, id: string, newSortOrder: number): void {
    this.mutate(scope, (state) => {
      const group = state.groups.find((g) => g.id === id);
      if (!group) {
        return false;
      }
      const sorted = state.groups
        .filter((g) => g.id !== id)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      sorted.splice(newSortOrder, 0, group);
      sorted.forEach((g, i) => {
        g.sortOrder = i;
      });
      state.groups = sorted;
    });
  }

  toggleGroupCollapse(scope: Scope, id: string): void {
    this.mutate(scope, (state) => {
      const group = state.groups.find((g) => g.id === id);
      if (!group) {
        return false;
      }
      group.collapsed = !group.collapsed;
    });
  }

  restoreTodo(scope: Scope, id: string): void {
    this.setTodoDone(scope, id, false);
  }

  cleanupExpiredArchive(): void {
    for (const scope of ["project", "global"] as Scope[]) {
      this.mutate(scope, (state) => {
        const now = Date.now();
        const before = state.todos.length;
        state.todos = state.todos.filter(
          (t) =>
            !t.done ||
            !t.completedAt ||
            now - t.completedAt < ARCHIVE_EXPIRY_MS,
        );
        return state.todos.length !== before;
      });
    }
  }

  // ---- Note operations ----

  addNote(scope: Scope, content: string): NoteItem | undefined {
    let newNote: NoteItem | undefined;
    const saved = this.mutate(scope, (state) => {
      newNote = {
        id: generateId(),
        content,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        sortOrder: state.notes.length,
      };
      state.notes.push(newNote);
    });
    return saved ? newNote : undefined;
  }

  editNote(scope: Scope, id: string, content: string): void {
    this.mutate(scope, (state) => {
      const note = state.notes.find((n) => n.id === id);
      if (!note) {
        return false;
      }
      note.content = content;
      note.updatedAt = Date.now();
    });
  }

  deleteNote(scope: Scope, id: string): void {
    this.mutate(scope, (state) => {
      state.notes = state.notes.filter((n) => n.id !== id);
      // Renumber sort orders
      state.notes
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .forEach((n, i) => {
          n.sortOrder = i;
        });
    });
  }

  reorderNote(scope: Scope, id: string, newSortOrder: number): void {
    this.mutate(scope, (state) => {
      const note = state.notes.find((n) => n.id === id);
      if (!note) {
        return false;
      }
      const sorted = state.notes
        .filter((n) => n.id !== id)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      sorted.splice(newSortOrder, 0, note);
      sorted.forEach((n, i) => {
        n.sortOrder = i;
      });
      state.notes = sorted;
    });
  }
}
