import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
// Plain JavaScript modules that ship with the plugin, without type declarations.
// @ts-expect-error no declarations
import { pinnedPackage } from "../../scripts/plugin-package.mjs";
// @ts-expect-error no declarations
import { ensureInstalled, installRoot, installedEntry, pinnedVersion, prune, PRUNE_AFTER_MS, stopInstall } from "../../scripts/server-install.mjs";
import { writeFakeServer } from "../helpers/fake-server-package.js";

const root = path.join(__dirname, "../..");
const launcher = path.join(root, "scripts/launch-server.mjs");
const plugin = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin/plugin.json"), "utf8"));

type OnExit = (error: Error | null) => void;

/** Stands in for npm: writes a fake package into the install dir and reports success on the next tick. */
function fakeInstall(script = "", calls: string[] = []) {
  return (dir: string, spec: string, onExit: OnExit) => {
    calls.push(spec);
    writeFakeServer(dir, script);
    setImmediate(() => onExit(null));
    return { kill() {} };
  };
}

describe("pinned npm package", () => {
  it("is the npm package at the plugin version", () => {
    expect(pinnedPackage()).toBe(`longterm-memory-mcp@${plugin.version}`);
    expect(pinnedVersion()).toBe(plugin.version);
  });

  it("matches the package.json version, which release-please bumps together with the plugin", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    expect(plugin.version).toBe(pkg.version);
  });
});

describe("plugin MCP server", () => {
  it("starts through the launcher, so the server version is pinned", () => {
    expect(plugin.mcpServers).toEqual({
      "longterm-memory": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/launch-server.mjs"] },
    });
  });
});

describe("server install", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ltm-install-"));
    env = { CLAUDE_PLUGIN_DATA: dir };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("lives in the plugin data dir, or under the home dir outside Claude Code", () => {
    expect(installRoot(env)).toBe(path.join(dir, "server"));
    expect(installRoot({})).toBe(path.join(os.homedir(), ".longterm-memory-mcp", "server"));
  });

  it("installs the pinned version once and then reuses it", async () => {
    const calls: string[] = [];
    const entry = await ensureInstalled(env, { install: fakeInstall("", calls) });
    expect(entry).toBe(path.join(dir, "server", plugin.version, "node_modules", "longterm-memory-mcp", "dist", "index.js"));
    expect(installedEntry(env)).toBe(entry);
    expect(await ensureInstalled(env, { install: fakeInstall("", calls) })).toBe(entry);
    expect(calls).toEqual([`longterm-memory-mcp@${plugin.version}`]);
    expect(fs.readdirSync(path.join(dir, "server"))).toEqual([plugin.version]);
  });

  it("lets sessions that start together share one install", async () => {
    const entries = await Promise.all([1, 2, 3].map(() => ensureInstalled(env, { install: fakeInstall() })));
    expect(new Set(entries).size).toBe(1);
    expect(fs.readdirSync(path.join(dir, "server"))).toEqual([plugin.version]);
  });

  it("replaces a version dir that has no bin entry instead of failing every start", async () => {
    const target = path.join(dir, "server", plugin.version);
    fs.mkdirSync(path.join(target, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(target, "leftover"), "");
    const entry = await ensureInstalled(env, { install: fakeInstall() });
    expect(entry).toBe(installedEntry(env));
    expect(fs.existsSync(path.join(target, "leftover"))).toBe(false);
    expect(fs.readdirSync(path.join(dir, "server"))).toEqual([plugin.version]);
  });

  it("stops the whole npm tree on Windows and signals npm elsewhere", () => {
    const calls: unknown[] = [];
    const child = { pid: 42, kill: (signal: string) => calls.push(["kill", signal]) };
    stopInstall(child, "SIGTERM", "win32", (...args: unknown[]) => calls.push(["taskkill", ...args.slice(0, 2)]));
    stopInstall(child, "SIGTERM", "linux");
    stopInstall(undefined, "SIGTERM", "linux");
    expect(calls).toEqual([
      ["taskkill", "taskkill", ["/pid", "42", "/T", "/F"]],
      ["kill", "SIGTERM"],
    ]);
  });

  it("leaves nothing behind when npm fails", async () => {
    const failing = (_dir: string, _spec: string, onExit: OnExit) => {
      setImmediate(() => onExit(new Error("npm install failed")));
      return { kill() {} };
    };
    await expect(ensureInstalled(env, { install: failing })).rejects.toThrow("npm install failed");
    expect(fs.readdirSync(path.join(dir, "server"))).toEqual([]);
    expect(installedEntry(env)).toBeNull();
  });

  it("rejects an install without the bin entry", async () => {
    const empty = (_dir: string, _spec: string, onExit: OnExit) => {
      setImmediate(() => onExit(null));
      return { kill() {} };
    };
    await expect(ensureInstalled(env, { install: empty })).rejects.toThrow("without its bin entry");
    expect(fs.readdirSync(path.join(dir, "server"))).toEqual([]);
  });

  it("prunes other versions and interrupted installs nobody started for a while", async () => {
    const server = path.join(dir, "server");
    const now = Date.now();
    const old = new Date(now - PRUNE_AFTER_MS - 60_000);
    for (const name of [plugin.version, "0.0.1", ".tmp-0.0.2-abc", "0.0.3"]) fs.mkdirSync(path.join(server, name), { recursive: true });
    for (const name of [plugin.version, "0.0.1", ".tmp-0.0.2-abc"]) fs.utimesSync(path.join(server, name), old, old);
    await prune(env, now);
    expect(fs.readdirSync(server).sort()).toEqual(["0.0.3", plugin.version].sort());
  });
});

describe("launcher", () => {
  const node = process.execPath;
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ltm-launch-"));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function start(script: string) {
    writeFakeServer(path.join(dir, "server", plugin.version), script);
    return spawn(node, [launcher], { env: { ...process.env, CLAUDE_PLUGIN_DATA: dir } });
  }

  it("runs the installed server in its own process, with stdio passed through and the server's exit code", async () => {
    const script =
      "process.stdin.on('data', d => process.stdout.write('echo:' + d + ' pid:' + process.pid)); process.stdin.on('end', () => process.exit(3));";
    const child = start(script);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end("ping");
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(out).toBe(`echo:ping pid:${child.pid}`);
    expect(code).toBe(3);
  });

  it.skipIf(process.platform === "win32")("lets the server handle SIGTERM itself", async () => {
    const script =
      "process.on('SIGTERM', () => { process.stdout.write('got SIGTERM'); process.exit(0); }); setInterval(() => {}, 1000); process.stdout.write('ready');";
    const child = start(script);
    let out = "";
    await new Promise<void>((resolve) => child.stdout.on("data", (d) => ((out += d), out.includes("ready") && resolve())));
    child.kill("SIGTERM");
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(out).toContain("got SIGTERM");
    expect(code).toBe(0);
  });

  it("exits 1 with a message, and writes nothing to stdout, when the install fails", async () => {
    const emptyBin = fs.mkdtempSync(path.join(dir, "bin-"));
    const child = spawn(node, [launcher], { env: { ...process.env, CLAUDE_PLUGIN_DATA: dir, PATH: emptyBin, Path: emptyBin } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("could not install the MCP server");
  });
});
