/**
 * The owner's name, for model- and user-visible text, resolved once per
 * process and cached. First rule that yields a valid name wins:
 *
 *   1. env PI_OWNER_NAME (the whole value: "Ada Lovelace" is invalid and falls through)
 *   2. env BOTSUN_OWNER_NAME (likewise)
 *   3. the account's full name: macOS `id -F`, Linux the GECOS field of
 *      `getent passwd "$USER"` up to the first comma — only its first word
 *   4. the fallback "the user"
 *
 * A valid name is 1-40 code points of Unicode letters, apostrophes, hyphens
 * and periods (after NFC). Anything else falls through.
 *
 * This is the shared contract with Botsun's pi-extension/botsun-core and its
 * Rust owner.rs: both resolve the same way except step 1, which is pi-only
 * (the Botsun server skips straight to BOTSUN_OWNER_NAME, then host.env).
 *
 * Mid-sentence, use `ownerName()` ("…tell Ada" / "…tell the user"). At the
 * start of a sentence, use `ownerNameCapitalized()`, which capitalizes only
 * the fallback ("The user…"); a real name is already capitalized.
 */

import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { userInfo } from "node:os";

const FALLBACK = "the user";

/** The same rule as Botsun's owner.rs: 1-40 letters, apostrophes, hyphens and periods. */
const VALID_NAME = /^(?=.*\p{L})[\p{L}'.-]{1,40}$/u;

function isValidName(candidate: string): boolean {
	return VALID_NAME.test(candidate.normalize("NFC"));
}

function firstWord(name: string): string {
	return name.trim().split(/\s+/u)[0] ?? "";
}

/** The account's full name, first word only, or null when none can be found. */
function accountName(): string | null {
	try {
		const options: ExecFileSyncOptionsWithStringEncoding = { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] };
		let full: string | undefined;
		if (process.platform === "darwin") {
			full = execFileSync("id", ["-F"], options).trim();
		} else if (process.platform === "linux") {
			const user = process.env.USER || userInfo().username;
			if (!user) return null;
			full = execFileSync("getent", ["passwd", user], options).trim().split(":")[4]?.split(",")[0]?.trim();
		}
		if (!full) return null;
		const word = firstWord(full).normalize("NFC");
		return isValidName(word) ? word : null;
	} catch {
		return null;
	}
}

let cached: string | null = null;

function resolve(): string {
	for (const env of [process.env.PI_OWNER_NAME, process.env.BOTSUN_OWNER_NAME]) {
		if (env && isValidName(env)) return env.normalize("NFC");
	}
	return accountName() ?? FALLBACK;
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
