/**
 * The owner's name, for model- and user-visible text, resolved once per
 * process and cached. First rule that yields a valid name wins:
 *
 *   1. env PI_OWNER_NAME
 *   2. env BOTSUN_OWNER_NAME
 *   3. the account's full name: macOS `id -F`, Linux the GECOS field of
 *      `getent passwd "$USER"` up to the first comma — only its first word
 *   4. the fallback "the user"
 *
 * A valid name is 1-40 characters of Unicode letters, apostrophes, hyphens
 * and periods, no control characters. Anything else falls through.
 *
 * This is the shared contract with Botsun's pi-extension/botsun-core: both
 * resolve the same way except step 1, which is pi-only (the Botsun server
 * skips straight to BOTSUN_OWNER_NAME, then its own host.env reader).
 *
 * Mid-sentence, use `ownerName()` ("…tell Ada" / "…tell the user"). At the
 * start of a sentence, use `ownerNameCapitalized()`, which capitalizes only
 * the fallback ("The user…"); a real name is already capitalized.
 */

import { execFileSync } from "node:child_process";

const FALLBACK = "the user";

/** 1-40 Unicode letters, apostrophes, hyphens and periods; no control characters. */
const VALID_NAME = /^[\p{L}][\p{L}'’.-]{0,39}$/u;

function isValidName(candidate: string): boolean {
	const trimmed = candidate.trim();
	return trimmed.length > 0 && trimmed.length <= 40 && VALID_NAME.test(trimmed);
}

function firstWord(name: string): string {
	return name.trim().split(/\s+/)[0] ?? name.trim();
}

/** The account's full name, first word only, or null when none can be found. */
function accountName(): string | null {
	try {
		const full =
			process.platform === "darwin"
				? execFileSync("id", ["-F"], { encoding: "utf8", timeout: 2_000 }).trim()
				: execFileSync("getent", ["passwd", process.env.USER ?? ""], { encoding: "utf8", timeout: 2_000 })
						.trim()
						.split(":")[4]
						?.split(",")[0]
						?.trim();
		if (!full) return null;
		const word = firstWord(full);
		return isValidName(word) ? word : null;
	} catch {
		return null;
	}
}

let cached: string | null = null;

function resolve(): string {
	for (const env of [process.env.PI_OWNER_NAME, process.env.BOTSUN_OWNER_NAME]) {
		if (env && isValidName(firstWord(env))) return firstWord(env);
	}
	const account = accountName();
	if (account) return account;
	return FALLBACK;
}

/** The owner's name for mid-sentence use, e.g. "tell Ada" or "tell the user". Cached per process. */
export function ownerName(): string {
	if (cached === null) cached = resolve();
	return cached;
}

/** The owner's name for the start of a sentence: capitalizes only the fallback ("The user…"). */
export function ownerNameCapitalized(): string {
	const name = ownerName();
	return name === FALLBACK ? "The user" : name;
}

/** Test-only: clears the cache so a test can set env and re-resolve. */
export function _resetOwnerNameCache(): void {
	cached = null;
}
