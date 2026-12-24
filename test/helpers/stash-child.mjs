/**
 * A second pi, as far as the stash store is concerned: a real process on the same agent dir.
 * argv: a start time (ms) to line several up, then a JSON list of calls, [op, ...args]. Prints the results as JSON.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const store = await import("../../lib/stash-store.ts");
const [start, calls] = [Number(process.argv[2]), JSON.parse(process.argv[3])];
while (Date.now() < start);

const out = [];
for (const [op, ...args] of calls) {
	if (op === "crash-saving") {
		// Dies with the lock held and the new file written but not yet in place.
		fs.renameSync = () => process.kill(process.pid, "SIGKILL");
		syncBuiltinESMExports();
		store.pushStash(...args);
	} else if (op === "slow-saving") {
		// Another pi takes over the lock, by age, after this one wrote its temp file.
		const [id] = args;
		const write = fs.writeFileSync;
		fs.writeFileSync = (file, ...rest) => {
			write(file, ...rest);
			if (!String(file).endsWith(".tmp")) return;
			const old = new Date(Date.now() - 60_000);
			fs.utimesSync(String(file).replace(/\.json\..*$/, ".json.lock"), old, old);
			execFileSync(process.execPath, [fileURLToPath(import.meta.url), "0", JSON.stringify([["pushStash", id, "theirs", "terminal"]])]);
		};
		syncBuiltinESMExports();
		try {
			store.pushStash(...args);
			out.push("saved");
		} catch (err) {
			out.push(err.message);
		}
	} else {
		out.push(store[op](...args));
	}
}
process.stdout.write(JSON.stringify(out));
