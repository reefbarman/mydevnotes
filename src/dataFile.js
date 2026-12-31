// Shared by the extension (compiled by tsc) and mcp-server.js (bundled by
// esbuild), so both processes follow the same locking and safety rules when
// touching ~/.mydevnotes/data.json. Plain JS so mcp-server.js can also run
// unbundled.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const LOCK_WAIT_MS = 3000;
const LOCK_RETRY_MS = 15;
// Locks are held for milliseconds and dead owners are detected directly. This
// only covers owners we can't check: reused pids, other hosts or containers.
const STALE_LOCK_MS = 60000;

/** @param {number} ms */
function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Some hosts forbid blocking waits on their main thread.
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* spin */
    }
  }
}

/** @param {string} holder */
function lockOwnerIsDead(holder) {
  try {
    const { pid, host } = JSON.parse(holder);
    // A pid means nothing on another machine or in another container.
    if (host !== os.hostname() || !Number.isInteger(pid)) return false;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/** @param {string} lockFile */
function removeStaleLock(lockFile) {
  try {
    const holder = fs.readFileSync(lockFile, "utf-8");
    const age = Date.now() - fs.statSync(lockFile).mtimeMs;
    if (age <= STALE_LOCK_MS && !lockOwnerIsDead(holder)) return false;

    // Move it aside first: if another process replaced the stale lock since we
    // read it, we can tell and put the live lock back.
    const moved = `${lockFile}.${crypto.randomUUID()}`;
    fs.renameSync(lockFile, moved);
    const isStaleLock = fs.readFileSync(moved, "utf-8") === holder;
    try {
      if (!isStaleLock) fs.linkSync(moved, lockFile);
    } finally {
      fs.unlinkSync(moved);
    }
    return isStaleLock;
  } catch {
    return false; // The lock changed under us; the caller retries.
  }
}

/** @param {string} lockFile */
function acquireLock(lockFile) {
  const token = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    id: crypto.randomUUID(),
  });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, token, { flag: "wx" });
      return token;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (removeStaleLock(lockFile)) continue;
    if (Date.now() >= deadline) {
      throw new Error(
        `My Dev Notes data is locked by another process (${lockFile}). Nothing was changed; try again shortly.`,
      );
    }
    sleep(LOCK_RETRY_MS);
  }
}

/**
 * @param {string} lockFile
 * @param {string} token
 */
function holdsLock(lockFile, token) {
  try {
    return fs.readFileSync(lockFile, "utf-8") === token;
  } catch {
    return false;
  }
}

/**
 * Atomically replace a file, so readers never see a partial write.
 * @param {string} file
 * @param {string} content
 * @param {() => void} beforeCommit Last check, after the slow write; may throw.
 */
function replaceFile(file, content, beforeCommit) {
  const tempFile = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempFile, content, { encoding: "utf-8", flush: true });
    beforeCommit();
    fs.renameSync(tempFile, file);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

/** @param {string} file */
function load(file) {
  /** @type {string} */
  let raw;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if (error.code === "ENOENT") return { data: {}, raw: undefined };
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    /* reported below */
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    const backup = `${file}.bak`;
    throw new Error(
      `My Dev Notes data file is damaged and was left untouched: ${file}. Repair it${
        fs.existsSync(backup) ? ` or restore the backup at ${backup}` : ""
      } before making changes.`,
    );
  }
  return { data, raw };
}

/**
 * Read every scope. A missing file is empty; an unreadable one throws.
 * @param {string} file
 * @returns {Record<string, any>}
 */
function readDataFile(file) {
  return load(file).data;
}

/**
 * Get a copy of one scope's state, or undefined if it has none. Changes are
 * saved only if the copy is assigned back. Throws rather than letting a caller
 * mistake malformed data for an empty list and overwrite it.
 * @param {Record<string, any>} data
 * @param {string} key
 * @returns {any}
 */
function getScopeState(data, key) {
  const state = data[key];
  if (state === undefined || state === null) return undefined;
  if (
    !Array.isArray(state.todos) ||
    !Array.isArray(state.groups) ||
    (state.notes !== undefined &&
      state.notes !== null &&
      !Array.isArray(state.notes))
  ) {
    throw new Error(
      `My Dev Notes data for "${key}" is malformed and was left untouched. Repair that entry in data.json before making changes.`,
    );
  }
  return structuredClone(state);
}

/**
 * Lock the file, re-read it, apply `change` to the fresh data and save. The
 * previous version is kept as `<file>.bak`. Nothing is written if `change`
 * throws or leaves the data as it was.
 * @template T
 * @param {string} file
 * @param {(data: Record<string, any>) => T} change
 * @returns {T}
 */
function updateDataFile(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  const token = acquireLock(lockFile);
  try {
    const { data, raw } = load(file);
    // Compare data, not text, so a file formatted differently is not rewritten
    // (and its backup replaced) by a change that did nothing.
    const before = JSON.stringify(data, null, 2);
    const result = change(data);
    const next = JSON.stringify(data, null, 2);
    if (next !== before) {
      const assertLocked = () => {
        if (!holdsLock(lockFile, token)) {
          throw new Error(
            "My Dev Notes lost its lock on the data file while saving. Nothing was changed; try again.",
          );
        }
      };
      if (raw !== undefined) replaceFile(`${file}.bak`, raw, assertLocked);
      replaceFile(file, next, assertLocked);
    }
    return result;
  } finally {
    if (holdsLock(lockFile, token)) fs.rmSync(lockFile, { force: true });
  }
}

module.exports = { getScopeState, readDataFile, updateDataFile };
