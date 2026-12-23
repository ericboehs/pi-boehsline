import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

import imagePaths, {
	attachImagePaths,
	attachImagePathsWithRaws,
	imageMimeForPath,
	imagePathFiles,
	imagePathTokens,
	matchesMagicBytes,
} from "../extensions/image-paths/index.ts";
import { stubCtx, stubPi } from "./helpers/stub-pi.mjs";

function tempDir(name) {
	return mkdtempSync(join(tmpdir(), `image-paths-${name}-`));
}

function chunk(type, data) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const kind = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([kind, data])) >>> 0);
	return Buffer.concat([length, kind, data, crc]);
}

function png(width, height) {
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const stride = width * 3 + 1;
	const raw = Buffer.alloc(stride * height);
	for (let y = 0; y < height; y++) {
		const row = y * stride;
		for (let x = 0; x < width; x++) {
			const offset = row + 1 + x * 3;
			raw[offset] = (x * 251) % 256;
			raw[offset + 1] = (y * 241) % 256;
			raw[offset + 2] = (x + y) % 256;
		}
	}
	return Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const TINY_PNG = png(1, 1);

function dimensions(bytes) {
	if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
		return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8) {
		let i = 2;
		while (i + 9 < bytes.length) {
			if (bytes[i] !== 0xff) {
				i++;
				continue;
			}
			const marker = bytes[i + 1];
			if (marker >= 0xc0 && marker <= 0xc3) {
				return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
			}
			if (marker >= 0xd0 && marker <= 0xd9) {
				i += 2;
				continue;
			}
			i += 2 + bytes.readUInt16BE(i + 2);
		}
	}
	throw new Error("unknown image format");
}

test("path tokens: absolute, tilde, quotes and escaped spaces; no URLs or hosts", () => {
	const tokens = imagePathTokens(
		'look at /tmp/shot.png, "~/My Shots/a b.png", \'/tmp/c d.jpg\', /tmp/e\\ f.gif. and http://x/y.png or //host/a.png or /tmp/a.txt',
		"/Users/erictest",
	);
	assert.deepEqual(
		tokens.map((token) => token.path),
		["/tmp/shot.png", "/Users/erictest/My Shots/a b.png", "/tmp/c d.jpg", "/tmp/e f.gif"],
	);
});

test("path tokens: shared parser cases", () => {
	const cases = JSON.parse(readFileSync(new URL("./fixtures/image-path-cases.json", import.meta.url), "utf8"));
	for (const item of cases) {
		const tokens = imagePathTokens(item.text, item.home);
		assert.deepEqual(tokens.map((token) => token.path), item.tokens, item.name);
		assert.deepEqual(tokens.map((token) => token.raw), item.raws, item.name);
	}
});

test("magic bytes must match the image extension", () => {
	assert.equal(matchesMagicBytes("image/png", TINY_PNG), true);
	assert.equal(matchesMagicBytes("image/png", Buffer.from("not a png")), false);
	assert.equal(matchesMagicBytes("image/jpeg", TINY_PNG), false);
	assert.equal(matchesMagicBytes("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(matchesMagicBytes("image/gif", Buffer.from("GIF89a")), true);
	assert.equal(matchesMagicBytes("image/gif", Buffer.from("GIF88a")), false);
	assert.equal(matchesMagicBytes("image/webp", Buffer.from("RIFFxxxxWEBP")), true);
	assert.equal(matchesMagicBytes("image/webp", Buffer.from("RIFFxxxxAVI ")), false);
	assert.equal(matchesMagicBytes("image/heic", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])), true);
	assert.equal(matchesMagicBytes("image/heic", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31])), false);
	assert.equal(matchesMagicBytes("image/heic", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])), false);
	assert.equal(imageMimeForPath("/tmp/A.JPEG"), "image/jpeg");
	assert.equal(imageMimeForPath("/tmp/a.svg"), null);
});

test("attach: real tiny PNG, fake PNG, missing file and a directory are handled", async () => {
	const dir = tempDir("validate");
	try {
		writeFileSync(join(dir, "real.png"), TINY_PNG);
		writeFileSync(join(dir, "fake.png"), "this is text, not a png");
		mkdirSync(join(dir, "folder.png"));
		const text = [join(dir, "real.png"), join(dir, "fake.png"), join(dir, "missing.png"), join(dir, "folder.png")].join("\n");
		const images = await attachImagePaths(text);
		assert.equal(images.length, 1);
		assert.equal(images[0].type, "image");
		assert.equal(images[0].mimeType, "image/png");
		const matches = await imagePathFiles(text);
		assert.deepEqual(matches.map((match) => match.path), [join(dir, "real.png")]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: tilde expansion and escaped spaces", async () => {
	const dir = tempDir("home");
	try {
		writeFileSync(join(dir, "shot.png"), TINY_PNG);
		writeFileSync(join(dir, "my shot.png"), TINY_PNG);
		const text = `~/shot.png and ${join(dir, "my")}\\ shot.png`;
		const images = await attachImagePaths(text, { home: dir });
		assert.equal(images.length, 2);
		assert.equal(images[0].mimeType, "image/png");
		const listed = await attachImagePaths('"~/shot.png"', { home: dir });
		assert.equal(listed.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: the sixth image is skipped", async () => {
	const dir = tempDir("six");
	try {
		const paths = [];
		for (let i = 0; i < 6; i++) {
			const path = join(dir, `shot-${i}.png`);
			writeFileSync(path, TINY_PNG);
			paths.push(path);
		}
		const images = await attachImagePaths(paths.join("\n"));
		assert.equal(images.length, 5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: size cap skips files over the limit", async () => {
	const dir = tempDir("cap");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		assert.equal((await attachImagePaths(path, { maxBytes: TINY_PNG.length })).length, 1);
		assert.equal((await attachImagePaths(path, { maxBytes: TINY_PNG.length - 1 })).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: FIFO and /dev/zero symlink resolve fast with no attachment", { timeout: 3000 }, async () => {
	const dir = tempDir("special");
	try {
		const fifo = join(dir, "x.png");
		execFileSync("mkfifo", [fifo]);
		symlinkSync("/dev/zero", join(dir, "z.png"));
		const started = Date.now();
		const images = await attachImagePaths(`${fifo}\n${join(dir, "z.png")}`);
		assert.deepEqual(images, []);
		assert.ok(Date.now() - started < 2000, "did not block");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: records only the raw tokens that were attached", async () => {
	const dir = tempDir("raws");
	try {
		const real = join(dir, "real.png");
		writeFileSync(real, TINY_PNG);
		writeFileSync(join(dir, "fake.png"), "not an image");
		const quoted = `'${real}'`;
		const attached = await attachImagePathsWithRaws(`${quoted} ${join(dir, "fake.png")}`);
		assert.equal(attached.images.length, 1);
		assert.deepEqual(attached.raws, [quoted]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attach: resize uses the model's inputLimits.images.resize", async () => {
	const dir = tempDir("resize");
	try {
		const path = join(dir, "big.png");
		writeFileSync(path, png(100, 80));
		const images = await attachImagePaths(path, { resizeOptions: { maxWidth: 10, maxHeight: 10 } });
		assert.equal(images.length, 1);
		const size = dimensions(Buffer.from(images[0].data, "base64"));
		assert.ok(size.width <= 10 && size.height <= 10, `${size.width}x${size.height}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: passes the model's inputLimits.images.resize", async () => {
	const dir = tempDir("handler-resize");
	try {
		const path = join(dir, "big.png");
		writeFileSync(path, png(100, 80));
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx } = stubCtx({ model: { inputLimits: { images: { resize: { maxWidth: 8, maxHeight: 8 } } } } });
		const result = await stub.fire("input", { type: "input", text: path, source: "interactive" }, ctx);
		assert.equal(result[0].images.length, 1);
		const size = dimensions(Buffer.from(result[0].images[0].data, "base64"));
		assert.ok(size.width <= 8 && size.height <= 8, `${size.width}x${size.height}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: the notice shows file names without control or direction characters", async () => {
	const dir = tempDir("unsafe-name");
	try {
		const path = join(dir, "red\u001b[31m\u202eshot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx, notes } = stubCtx();
		const result = await stub.fire("input", { type: "input", text: `'${path}'`, source: "interactive" }, ctx);
		assert.equal(result[0].images.length, 1);
		assert.equal(notes.length, 1);
		assert.doesNotMatch(notes[0][1], /[\u001b\u202e]/);
		assert.match(notes[0][1], /from paths: red ?\[31mshot\.png$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: the five-image cap counts pasted images", async () => {
	const dir = tempDir("pasted-cap");
	try {
		const paths = [];
		for (let i = 0; i < 2; i++) {
			const path = join(dir, `shot-${i}.png`);
			writeFileSync(path, TINY_PNG);
			paths.push(path);
		}
		const existing = (count) =>
			Array.from({ length: count }, (_, i) => ({ type: "image", data: "AAAA", mimeType: "image/png", i }));
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx, notes } = stubCtx();
		const result = await stub.fire(
			"input",
			{ type: "input", text: paths.join("\n"), images: existing(4), source: "interactive" },
			ctx,
		);
		assert.equal(result[0].images.length, 5);
		assert.equal(result[0].images.filter((image) => image.data === "AAAA").length, 4);
		assert.deepEqual(notes, [["info", "Attached 1 image from paths: shot-0.png"]]);

		const full = stubCtx();
		const none = await stub.fire(
			"input",
			{ type: "input", text: paths.join("\n"), images: existing(5), source: "interactive" },
			full.ctx,
		);
		assert.equal(none[0], undefined);
		assert.deepEqual(full.notes, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: records attached raws in a session entry tied to the user message", async () => {
	const dir = tempDir("record");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx } = stubCtx();
		const text = `look ${path}`;
		await stub.fire("input", { type: "input", text, source: "interactive" }, ctx);
		await stub.fire(
			"message_end",
			{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } },
			ctx,
		);
		assert.deepEqual(stub.entries, []);
		await stub.fire(
			"message_end",
			{ type: "message_end", message: { role: "user", content: [{ type: "text", text }, { type: "image", data: "AAAA", mimeType: "image/png" }] } },
			ctx,
		);
		assert.deepEqual(stub.entries, [{ type: "custom", customType: "image-paths", data: { raws: [path] } }]);
		await stub.fire(
			"message_end",
			{ type: "message_end", message: { role: "user", content: [{ type: "text", text: "other" }] } },
			ctx,
		);
		assert.equal(stub.entries.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: a later message naming the same path writes no record after a missed message_end", async () => {
	const dir = tempDir("stale");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx } = stubCtx();
		await stub.fire("input", { type: "input", text: `look ${path}`, source: "interactive" }, ctx);
		await stub.fire(
			"message_end",
			{
				type: "message_end",
				message: {
					role: "user",
					content: [
						{ type: "text", text: `see ${path}` },
						{ type: "image", data: "AAAA", mimeType: "image/png" },
					],
				},
			},
			ctx,
		);
		assert.deepEqual(stub.entries, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: agent_end clears stale pending when nothing is queued", async () => {
	const dir = tempDir("stale-end");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx } = stubCtx({ hasPendingMessages: () => false });
		const text = `look ${path}`;
		await stub.fire("input", { type: "input", text, source: "interactive" }, ctx);
		await stub.fire("agent_end", { type: "agent_end", messages: [] }, ctx);
		await stub.fire(
			"message_end",
			{
				type: "message_end",
				message: {
					role: "user",
					content: [{ type: "text", text }, { type: "image", data: "AAAA", mimeType: "image/png" }],
				},
			},
			ctx,
		);
		assert.deepEqual(stub.entries, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: pending is capped at eight entries", async () => {
	const dir = tempDir("pending-cap");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx } = stubCtx();
		for (let i = 0; i < 9; i++) {
			await stub.fire("input", { type: "input", text: `${i} ${path}`, source: "interactive" }, ctx);
		}
		const text = `0 ${path}`;
		await stub.fire(
			"message_end",
			{
				type: "message_end",
				message: {
					role: "user",
					content: [{ type: "text", text }, { type: "image", data: "AAAA", mimeType: "image/png" }],
				},
			},
			ctx,
		);
		assert.deepEqual(stub.entries, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("input handler: only interactive input, keeps text and existing images, notices", async () => {
	const dir = tempDir("handler");
	try {
		const path = join(dir, "shot.png");
		writeFileSync(path, TINY_PNG);
		const stub = stubPi();
		imagePaths(stub.pi);
		const { ctx, notes } = stubCtx();
		const existing = { type: "image", data: "AAAA", mimeType: "image/png" };
		const result = await stub.fire("input", { type: "input", text: `look ${path}`, images: [existing], source: "interactive" }, ctx);
		assert.equal(result[0].action, "transform");
		assert.equal(result[0].text, `look ${path}`);
		assert.equal(result[0].images.length, 2);
		assert.equal(result[0].images[0], existing);
		assert.deepEqual(notes, [["info", "Attached 1 image from paths: shot.png"]]);

		const second = stubCtx();
		const two = await stub.fire("input", { type: "input", text: `${path}\n${path}`, source: "interactive" }, second.ctx);
		assert.equal(two[0].images.length, 2);
		assert.deepEqual(second.notes, [["info", "Attached 2 images from paths: shot.png, shot.png"]]);

		const rpcNotes = stubCtx();
		const rpc = await stub.fire("input", { type: "input", text: `look ${path}`, source: "rpc" }, rpcNotes.ctx);
		assert.equal(rpc[0], undefined);
		assert.deepEqual(rpcNotes.notes, []);
		const extensionNotes = stubCtx();
		const extension = await stub.fire(
			"input",
			{ type: "input", text: `look ${path}`, source: "extension" },
			extensionNotes.ctx,
		);
		assert.equal(extension[0], undefined);
		assert.deepEqual(extensionNotes.notes, []);

		const none = stubCtx();
		const plain = await stub.fire("input", { type: "input", text: "no path here", source: "interactive" }, none.ctx);
		assert.equal(plain[0], undefined);
		assert.deepEqual(none.notes, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
