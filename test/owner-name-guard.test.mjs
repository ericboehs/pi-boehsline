/**
 * Guard: "Eric" must never appear inside a string or template literal in shipped
 * source (see ROOTS), excluding tests and *.md. Comments are
 * fine. A small allowlist covers wire identifiers, file paths and the like, each with
 * a reason.
 *
 * `literalsOf` is a small hand-rolled scanner, not a real parser: it tracks line
 * comments, block comments, quoted strings, and template literals (recursing into
 * `${…}` interpolation for nested literals). Good enough for this codebase's style;
 * it does not need to be bullet-proof, only to catch a stray "Eric" in prose a model
 * or user reads.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const ROOTS = ["extensions", "lib", "packages", "defaults", "bin", "scripts", "native"];
const SOURCE_EXT = new Set([".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".swift", ".sh", ""]);
const SKIP_DIRS = new Set(["node_modules", "test", "tests", "fixtures", "dist", "build", ".git"]);

/**
 * The files git would ship: tracked, plus untracked ones not ignored (a new file is checked
 * before its first commit). null outside a git checkout, where every file counts. A locally
 * built binary such as bin/notif-watch is ignored, so its bytes never read as literals.
 */
function gitVisible(dir = root) {
	try {
		const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
			cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
		});
		return new Set(out.split("\0").filter(Boolean).map((p) => join(dir, p)));
	} catch {
		return null;
	}
}

/** Every shipped source file under root/<ROOTS>, excluding tests, fixtures, *.md and git-ignored files. */
function sourceFiles() {
	const visible = gitVisible();
	const out = [];
	const walk = (dir, r) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				walk(path, r);
				continue;
			}
			if (!SOURCE_EXT.has(extname(entry.name)) && !(r === "defaults" && entry.name.endsWith(".json"))) continue;
			if (/\.test\.(m|c)?[jt]s$/.test(entry.name)) continue;
			if (entry.name.endsWith(".d.ts")) continue;
			if (visible && !visible.has(path)) continue;
			out.push(path);
		}
	};
	for (const r of ROOTS) {
		const dir = join(root, r);
		if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir, r);
	}
	return out;
}

/**
 * A keyword after which a bare `/` starts a regex literal, not division (the ones that
 * plausibly precede one in this codebase).
 */
const REGEX_KEYWORDS = new Set([
	"return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case",
	"do", "else", "yield", "await", "default", "from", "as",
]);

/**
 * Scans `src[i..n)` for string, template and regex literals, skipping comments and
 * correctly stepping over regex literals (so a quote inside a character class, e.g.
 * `[^\p{L}'-]`, is never mistaken for the start of a string). When `stopAtBrace` is
 * set (scanning a template's `${…}`), returns at the matching `}` with `index` just
 * past it; otherwise runs to the end of `src`. `literals` is every string/template
 * piece found, comments excluded, with nested `${…}` literals included.
 */
function scan(src, i, n, stopAtBrace) {
	const out = [];
	let prevValue = false; // true when the last token was a value: a `/` after it is division
	let depth = 0;
	while (i < n) {
		const c = src[i];
		if (c === " " || c === "\t" || c === "\n" || c === "\r") {
			i++;
			continue;
		}
		if (c === "/" && src[i + 1] === "/") {
			const end = src.indexOf("\n", i);
			i = end === -1 ? n : end;
			continue;
		}
		if (c === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end === -1 ? n : end + 2;
			continue;
		}
		if (c === '"' || c === "'") {
			let j = i + 1;
			let buf = "";
			while (j < n && src[j] !== c) {
				if (src[j] === "\\") {
					buf += src.slice(j, j + 2);
					j += 2;
					continue;
				}
				buf += src[j];
				j++;
			}
			out.push(buf);
			i = j + 1;
			prevValue = true;
			continue;
		}
		if (c === "`") {
			let j = i + 1;
			let buf = "";
			while (j < n && src[j] !== "`") {
				if (src[j] === "\\") {
					buf += src.slice(j, j + 2);
					j += 2;
					continue;
				}
				if (src[j] === "$" && src[j + 1] === "{") {
					out.push(buf);
					buf = "";
					const inner = scan(src, j + 2, n, true);
					out.push(...inner.literals);
					j = inner.index;
					continue;
				}
				buf += src[j];
				j++;
			}
			out.push(buf);
			i = j + 1;
			prevValue = true;
			continue;
		}
		if (c === "/" && !prevValue) {
			let j = i + 1;
			let inClass = false;
			while (j < n) {
				if (src[j] === "\\") {
					j += 2;
					continue;
				}
				if (src[j] === "[") inClass = true;
				else if (src[j] === "]") inClass = false;
				else if (src[j] === "/" && !inClass) {
					j++;
					break;
				} else if (src[j] === "\n") break; // unterminated: give up on it as a regex
				j++;
			}
			while (j < n && /[a-z]/i.test(src[j])) j++; // flags
			i = j;
			prevValue = true;
			continue;
		}
		if (stopAtBrace && c === "{") {
			depth++;
			prevValue = false;
			i++;
			continue;
		}
		if (stopAtBrace && c === "}") {
			if (depth === 0) return { literals: out, index: i + 1 };
			depth--;
			prevValue = true;
			i++;
			continue;
		}
		if (/[\w$]/.test(c)) {
			let j = i;
			while (j < n && /[\w$]/.test(src[j])) j++;
			const word = src.slice(i, j);
			i = j;
			prevValue = !REGEX_KEYWORDS.has(word);
			continue;
		}
		if (c === ")" || c === "]") {
			prevValue = true;
			i++;
			continue;
		}
		prevValue = false;
		i++;
	}
	return { literals: out, index: i };
}

/** The text of every string and template literal in `src` (comments excluded). */
function literalsOf(src) {
	return scan(src, 0, src.length, false).literals;
}

/**
 * Allowed literals containing "Eric": wire identifiers, file paths, and the like that
 * are not prose a model or user reads. Each entry is [substring, reason].
 */
const ALLOW = [];

test("no shipped prose literal names or genders the owner outside the allowlist", () => {
	const hits = [];
	for (const file of sourceFiles()) {
		const src = readFileSync(file, "utf8");
		for (const literal of literalsOf(src)) {
			if (!/\bEric\b/.test(literal) && !/\b(?:he|his|him)\b/i.test(literal)) continue;
			if (ALLOW.some(([allowed]) => literal.includes(allowed))) continue;
			hits.push(`${relative(root, file)}: ${JSON.stringify(literal.slice(0, 120))}`);
		}
	}
	assert.deepEqual(hits, []);
});

test("the scanner itself catches a planted \"Eric\" (revert-check)", () => {
	const planted = 'export const X = "hi Eric";';
	const hits = literalsOf(planted).filter((l) => /\bEric\b/.test(l));
	assert.deepEqual(hits, ["hi Eric"]);
});

test("the scanner ignores \"Eric\" inside a comment, including one that quotes it", () => {
	const commented = '// a comment that says "Eric" in quotes\nconst y = 1;';
	const hits = literalsOf(commented).filter((l) => /\bEric\b/.test(l));
	assert.deepEqual(hits, []);
});

test("the scanner finds a nested literal inside template interpolation", () => {
	const nested = "const z = `outer ${cond ? \"Eric\" : \"ok\"}`;";
	const hits = literalsOf(nested).filter((l) => /\bEric\b/.test(l));
	assert.deepEqual(hits, ["Eric"]);
});

test("only files git would ship are scanned: ignored local builds are skipped, new untracked files are not", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "owner-guard-")));
	try {
		const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
		git("init", "-q");
		writeFileSync(join(dir, ".gitignore"), "built\n");
		writeFileSync(join(dir, "tracked.ts"), "");
		writeFileSync(join(dir, "fresh.ts"), "");
		writeFileSync(join(dir, "built"), "");
		git("add", "tracked.ts");
		const visible = gitVisible(dir);
		assert.ok(visible.has(join(dir, "tracked.ts")));
		assert.ok(visible.has(join(dir, "fresh.ts")));
		assert.equal(visible.has(join(dir, "built")), false);
		assert.equal(gitVisible(join(dir, "missing")), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
