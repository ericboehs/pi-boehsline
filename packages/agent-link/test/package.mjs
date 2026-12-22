import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("the npm files allowlist ships every extension and its dependencies", async (t) => {
  const root = new URL("../", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  // Stage outside the checkout so even imports escaping the package must fail.
  const dir = mkdtempSync(join(tmpdir(), "agent-link-package-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(new URL("../../../node_modules", import.meta.url), join(dir, "node_modules"), "dir");
  for (const file of ["package.json", ...manifest.files]) {
    cpSync(new URL(file, root), join(dir, file), { recursive: true });
  }
  for (const file of new Set([...manifest.pi.extensions, ...manifest.files.filter((f) => f.endsWith(".ts"))])) {
    await import(pathToFileURL(join(dir, file)));
  }
});
