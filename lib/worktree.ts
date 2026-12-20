import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function linkedWorktree(cwd: string): { root: string; repo: string } | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    let text: string;
    try {
      text = readFileSync(join(dir, ".git"), "utf8");
    } catch (error) {
      // EISDIR: a main checkout. ENOENT: keep walking up.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(dir) === dir) return undefined;
      continue;
    }
    const gitDir = text.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    if (!gitDir) return undefined;
    const absGitDir = resolve(dir, gitDir);
    try {
      const common = resolve(absGitDir, readFileSync(join(absGitDir, "commondir"), "utf8").trim());
      const repo = basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "");
      return { root: dir, repo };
    } catch {
      // No commondir: a submodule, not a worktree.
      return undefined;
    }
  }
}
