import test from "node:test";
import assert from "node:assert/strict";
import { residentParent } from "../extensions/opt-in/botsun-owner/events.ts";

const features = new Set(["resident_children"]);
for (const raw of ["", "Earl", "@devbox", "Earl@", "Earl@---", " Earl@devbox", "A/B@devbox", `${"a".repeat(65)}@devbox`]) {
	test(`invalid resident parent ${JSON.stringify(raw)} sends nothing`, () => {
		assert.equal(residentParent(features, raw), undefined);
	});
}

test("resident parent normalizes explicit hostnames", () => {
	for (const [raw, host] of [["devbox", "devbox"], ["Devbox.local", "devbox"], ["Buildbox-2.lan", "buildbox-2"], ["_Dev__Box_.lan", "dev-box"]]) {
		assert.deepEqual(residentParent(features, `Earl@${raw}`), { name: "Earl", host });
	}
	const name = `A B.-_${"x".repeat(58)}`;
	assert.deepEqual(residentParent(features, `${name}@buildbox`), { name, host: "buildbox" });
});

test("older hosts get no resident parent", () => {
	assert.equal(residentParent(new Set(["model_pages"]), "Earl@devbox"), undefined);
});
