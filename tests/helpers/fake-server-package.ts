import fs from "fs";
import path from "path";

/**
 * Writes a stand-in for an installed longterm-memory-mcp package into `dir`, laid out as npm installs it,
 * with `script` as the bin entry. Returns the entry's path.
 */
export function writeFakeServer(dir: string, script: string): string {
  const pkgDir = path.join(dir, "node_modules", "longterm-memory-mcp");
  fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "longterm-memory-mcp", type: "module", bin: { "longterm-memory-mcp": "dist/index.js" } }),
  );
  const entry = path.join(pkgDir, "dist", "index.js");
  fs.writeFileSync(entry, script);
  return entry;
}
