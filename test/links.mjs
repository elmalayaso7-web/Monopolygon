// Comprueba que cada enlace interno de las páginas apunte a un archivo que existe.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(new URL("../", import.meta.url).pathname);
const pages = fs.readdirSync(root).filter((file) => file.endsWith(".html"));
const broken = [];

for (const page of pages) {
  const html = fs
    .readFileSync(path.join(root, page), "utf8")
    .replace(/<script[\s\S]*?<\/script>/gi, "");
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/gi)) {
    const ref = match[1].trim();
    if (!ref || ref.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
    const clean = ref.split("#")[0].split("?")[0];
    if (!clean) continue;
    if (!fs.existsSync(path.resolve(root, clean))) broken.push(`${page} → ${ref}`);
  }
}

assert.deepEqual(broken, [], `Enlaces internos rotos:\n${broken.join("\n")}`);
console.log(`✓ ${pages.length} páginas sin enlaces internos rotos`);
