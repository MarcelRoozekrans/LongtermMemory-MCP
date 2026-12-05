#!/usr/bin/env node
/**
 * Starts the MCP server for the longterm-memory plugin, pinned to the plugin version.
 * Plain Node, no dependencies.
 *
 * The pinned package is installed once into the plugin's data dir (scripts/server-install.mjs); after that the
 * launcher imports the server's entry into its own process. Each session then runs one node process, instead
 * of a launcher, `npm exec`, `sh` and the server. Because the server runs in this process, it receives
 * signals itself and its exit code is the process's exit code.
 */

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ensureInstalled, prune, stopInstall } from "./server-install.mjs";

/** Installs the pinned version when needed and returns its entry. A signal during the install stops npm and exits. */
export async function resolveServer(env, options = {}) {
  let child;
  const stop = (signal) => {
    stopInstall(child, signal);
    process.exit(1);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);
  try {
    return await ensureInstalled(env, { ...options, onChild: (c) => (child = c) });
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

/** Runs the server entry in this process. The server reads stdin, writes the MCP protocol to stdout and owns the exit code. */
export async function runServer(entry) {
  await import(pathToFileURL(entry).href);
}

export async function main(env = process.env) {
  let entry;
  try {
    entry = await resolveServer(env);
  } catch (error) {
    process.stderr.write(`longterm-memory: could not install the MCP server: ${error.message}\n`);
    process.exit(1);
  }
  prune(env).catch(() => {});
  await runServer(entry);
}

// Node resolves symlinks for the main module, so compare against the real path.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`longterm-memory: could not start the MCP server: ${error.message}\n`);
    process.exit(1);
  });
}
