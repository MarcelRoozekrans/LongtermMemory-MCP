/**
 * Installs the pinned server package once, so the plugin can run it with plain `node` instead of a
 * resident `npx` → `npm exec` → `sh` chain per session.
 *
 * Layout: <root>/<version>/node_modules/longterm-memory-mcp. <root> is the plugin's data dir
 * (CLAUDE_PLUGIN_DATA), or ~/.longterm-memory-mcp/server when the launcher runs outside Claude Code.
 * An install goes into a temporary dir that is renamed into place when complete, so sessions that start
 * together never see a half-installed version: the first rename wins and the others drop their copy.
 * Plain Node, no dependencies.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pinnedPackage } from "./plugin-package.mjs";

export const PACKAGE = "longterm-memory-mcp";
/** A version dir nobody started for this long is removed. A session that runs longer than this keeps its loaded code. */
export const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const TMP_PREFIX = ".tmp-";

export function installRoot(env) {
  return env.CLAUDE_PLUGIN_DATA
    ? path.join(env.CLAUDE_PLUGIN_DATA, "server")
    : path.join(os.homedir(), ".longterm-memory-mcp", "server");
}

export function pinnedVersion() {
  return pinnedPackage().slice(PACKAGE.length + 1);
}

/** The server's bin entry inside an install dir, or null when that dir holds no complete install. */
export function serverEntry(dir) {
  try {
    const pkgDir = path.join(dir, "node_modules", PACKAGE);
    const { bin } = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    const entry = path.join(pkgDir, typeof bin === "string" ? bin : bin[PACKAGE]);
    return fs.existsSync(entry) ? entry : null;
  } catch {
    return null;
  }
}

/** The installed entry of the pinned version, or null. */
export function installedEntry(env) {
  return serverEntry(path.join(installRoot(env), pinnedVersion()));
}

/**
 * Runs `npm install <spec>` in dir. npm's stdout goes to stderr, because the launcher's stdout is the MCP channel.
 * Returns the npm child, so the launcher can stop it on a signal.
 */
export function npmInstall(dir, spec, onExit) {
  // On Windows `npm` is a .cmd shim that only runs through a shell.
  const child = spawn(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--no-package-lock", "--loglevel=error", spec],
    { cwd: dir, stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32" },
  );
  child.stdout.pipe(process.stderr);
  child.on("error", (error) => onExit(error));
  child.on("exit", (code, signal) =>
    onExit(code === 0 ? null : new Error(`npm install ${spec} failed (${signal ?? `exit code ${code}`})`)),
  );
  return child;
}

/** Stops an install. On Windows npm runs under cmd.exe, and killing the shell would leave npm running, so the whole tree goes. */
export function stopInstall(child, signal, platform = process.platform, taskkill = spawnSync) {
  if (!child?.pid) return;
  if (platform === "win32") taskkill("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill(signal);
}

function renameWithRetry(from, to) {
  // Windows can briefly refuse a rename while a scanner holds a freshly written file.
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (fs.existsSync(to) || attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * attempt);
    }
  }
}

/**
 * Returns the entry of the pinned version, installing it first when it is missing.
 * `install(dir, spec, onExit)` is npmInstall; tests pass a fake. `onChild` receives the install child.
 */
export async function ensureInstalled(env, { install = npmInstall, onChild = () => {} } = {}) {
  const root = installRoot(env);
  const version = pinnedVersion();
  const target = path.join(root, version);
  const existing = serverEntry(target);
  if (existing) {
    touch(target);
    return existing;
  }

  fs.mkdirSync(root, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(root, `${TMP_PREFIX}${version}-`));
  try {
    fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ private: true }) + "\n");
    await new Promise((resolve, reject) => {
      onChild(install(tmp, `${PACKAGE}@${version}`, (error) => (error ? reject(error) : resolve())));
    });
    if (!serverEntry(tmp)) throw new Error(`npm installed ${PACKAGE}@${version} without its bin entry`);
    try {
      renameWithRetry(tmp, target);
    } catch (error) {
      // Another session finished first: use its copy.
      if (serverEntry(target)) return serverEntry(target);
      // A target without a bin entry, left by a broken copy, would make every start fail: move it aside and retry.
      if (!fs.existsSync(target)) throw error;
      const broken = `${tmp}-broken`;
      try {
        fs.renameSync(target, broken);
        fs.rmSync(broken, { recursive: true, force: true });
      } catch {
        // Another session is repairing it at the same moment.
      }
      try {
        renameWithRetry(tmp, target);
      } catch (retryError) {
        if (!serverEntry(target)) throw retryError;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return serverEntry(target);
}

function touch(dir) {
  try {
    const now = new Date();
    fs.utimesSync(dir, now, now);
  } catch {
    // Only the prune age depends on it.
  }
}

/** Removes other versions, and leftovers of interrupted installs, that nobody started for PRUNE_AFTER_MS. */
export async function prune(env, now = Date.now()) {
  const root = installRoot(env);
  const keep = pinnedVersion();
  let names;
  try {
    names = await fs.promises.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === keep) continue;
    const dir = path.join(root, name);
    try {
      const { mtimeMs } = await fs.promises.stat(dir);
      if (now - mtimeMs > PRUNE_AFTER_MS) await fs.promises.rm(dir, { recursive: true, force: true });
    } catch {
      // Best effort: a dir in use on Windows stays until a later start.
    }
  }
}
