/**
 * A second pi, as far as the stash store is concerned: a real process on the same agent dir.
 * argv: a start time (ms) to line several up, then a JSON list of calls, [op, ...args]. Prints the results as JSON.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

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
	} else {
		out.push(store[op](...args));
	}
}
process.stdout.write(JSON.stringify(out));
