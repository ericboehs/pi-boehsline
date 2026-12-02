/**
 * Small file and process helpers shared by extensions that each kept a copy.
 *
 * writeAtomic: readers never see a half-written file. The temp file sits beside the
 * target (same filesystem, so the rename is atomic), gets a random name opened with
 * O_EXCL | O_NOFOLLOW (a planted file or symlink makes it fail instead of being written
 * through), is fsynced before the rename, and is removed when anything fails.
 *
 * pidAlive: signal 0 probes a pid without touching it. EPERM means the process exists
 * but belongs to someone else, so it counts as alive; a non-positive or non-integer pid
 * never does (kill(0) and kill(-1) address process groups).
 */

import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export function writeAtomic(file: string, data: string | Buffer, opts: { mode?: number } = {}): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, opts.mode ?? 0o600);
		try {
			writeSync(fd, typeof data === "string" ? Buffer.from(data) : data);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, file);
	} catch (e) {
		try {
			unlinkSync(tmp);
		} catch {
			// never created, or already renamed
		}
		throw e;
	}
}

export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}
