// /icon's picker, drawn: each look's idle frame (blinking, as the avatar does) beside its name, in the color it would get, and
// then the chosen look in every color. The frames are Botsun's exported strips
// (~/.local/share/botsun/icons/<look>/<color>.png, `bin/botsun icons export`), shown with Kitty
// graphics through Unicode placeholders (U=1), wrapped for tmux passthrough, so a picture sits in
// text cells pi-tui lays out like any other. A terminal that can't draw them (or no strips) gets
// pi's plain select, as before. Shared by botsun-owner's /icon and session-icon's.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { canDrawIcons, frameFor, iconsDir, kittyBlinking, kittyDelete, placeholderRow } from "./botsun-icons.ts";
import { labelOf, looksOf, type IconCatalog } from "./icon-catalog.ts";

// The strips and the Kitty graphics are lib/botsun-icons.ts (the footer avatar draws them too).

// ── The picker ────────────────────────────────────────────────────────────────

export interface PickItem {
	value: string;
	label: string;
	/** The strip to draw, or none (automatic, keep color). */
	look?: string;
	color?: string;
}

const ICON_COLS = 4;
const ICON_ROWS = 2;
const ICON_PX = 64;
const LABEL_MAX = 22;

/**
 * A grid of items, each its picture (ICON_COLS x ICON_ROWS cells) and name. Type to filter, arrows
 * to move, Enter to pick, Esc to cancel. Resolves to the picked value, or undefined.
 */
export async function pickDrawn(ctx: ExtensionContext, title: string, items: PickItem[], initial?: string): Promise<string | undefined> {
	const dir = iconsDir();
	const write = (s: string) => {
		try { process.stdout.write(s); } catch {}
	};
	const ids = new Map<string, number>(); // "look/color" -> image id, sent this picker
	const sent = new Set<number>();
	let closed = false;
	const newId = () => 0x100000 + Math.floor(Math.random() * 0xeffff);
	const idFor = (look: string, color: string) => {
		const k = `${look}/${color}`;
		let id = ids.get(k);
		if (!id) {
			id = newId();
			ids.set(k, id);
		}
		return id;
	};

	try {
		return await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
			let query = "";
			let selected = Math.max(0, items.findIndex((i) => i.value === initial));
			let top = 0; // first grid row shown
			const shown = () => (query ? items.filter((i) => i.value.includes(query) || i.label.toLowerCase().includes(query)) : items);
			const send = (look: string, color: string, id: number) => {
				if (sent.has(id)) return;
				sent.add(id);
				void frameFor(dir, look, color, ICON_PX).then((f) => {
					if (!f || closed) return;
					// Each blinks on its own clock, so the grid doesn't blink in step.
					write(kittyBlinking(id, f.w, f.h, f.z, f.blinks, ICON_COLS, ICON_ROWS, 2500 + Math.random() * 3500));
					tui.requestRender();
				});
			};
			const layout = (width: number) => {
				const label = Math.min(LABEL_MAX, Math.max(4, ...items.map((i) => i.label.length)));
				const cols = Math.max(1, Math.floor(width / (ICON_COLS + 1 + label + 2)));
				const termRows = (tui as { terminal?: { rows?: number } }).terminal?.rows ?? 30;
				const gridRows = Math.max(2, Math.min(12, Math.floor((termRows - 8) / ICON_ROWS)));
				return { label, cols, gridRows };
			};
			let lastCols = 1;
			let lastRows = 6;
			const move = (d: number) => {
				const n = shown().length;
				if (!n) return;
				selected = Math.max(0, Math.min(n - 1, selected + d));
				tui.requestRender();
			};
			return {
				render(width: number): string[] {
					const list = shown();
					if (selected >= list.length) selected = Math.max(0, list.length - 1);
					const { label, cols, gridRows } = layout(width);
					lastCols = cols;
					lastRows = gridRows;
					const row = Math.floor(selected / cols);
					if (row < top) top = row;
					if (row >= top + gridRows) top = row - gridRows + 1;
					const total = Math.ceil(list.length / cols);
					if (top > Math.max(0, total - gridRows)) top = Math.max(0, total - gridRows);
					const lines: string[] = [];
					lines.push(truncateToWidth(theme.fg("accent", theme.bold(title)) + theme.fg("dim", query ? `  filter: ${query}` : "  type to filter"), width));
					for (let r = top; r < Math.min(total, top + gridRows); r++) {
						const parts: string[][] = Array.from({ length: ICON_ROWS }, () => []);
						for (let c = 0; c < cols; c++) {
							const idx = r * cols + c;
							const item = list[idx];
							if (!item) break;
							const sel = idx === selected;
							let pic: string[] | null = null;
							if (item.look && item.color) {
								const id = idFor(item.look, item.color);
								send(item.look, item.color, id);
								pic = Array.from({ length: ICON_ROWS }, (_, k) => placeholderRow(id, k, ICON_COLS));
							}
							const name = item.label.length > label ? `${item.label.slice(0, label - 1)}…` : item.label;
							const text = sel ? theme.fg("accent", theme.bold(name)) : name;
							const pad = " ".repeat(Math.max(0, label - visibleWidth(name)));
							for (let k = 0; k < ICON_ROWS; k++) {
								const icon = pic ? pic[k]! : " ".repeat(ICON_COLS);
								const mark = k === 0 ? (sel ? theme.fg("accent", "›") : " ") : " ";
								const words = k === 0 ? text + pad : " ".repeat(label);
								parts[k]!.push(`${icon}${mark}${words}  `);
							}
						}
						for (const p of parts) lines.push(truncateToWidth(p.join(""), width));
					}
					if (!list.length) lines.push(theme.fg("dim", "  no match"));
					const more = total > gridRows ? `  ${top + 1}-${Math.min(total, top + gridRows)} of ${total} rows` : "";
					lines.push(truncateToWidth(theme.fg("dim", `↑↓←→ move · enter pick · esc cancel${more}`), width));
					return lines;
				},
				handleInput(data: string): void {
					if (keybindings.matches(data, "tui.select.cancel")) {
						if (query) {
							query = "";
							selected = 0;
							tui.requestRender();
							return;
						}
						done(undefined);
						return;
					}
					if (keybindings.matches(data, "tui.select.confirm")) {
						done(shown()[selected]?.value);
						return;
					}
					if (keybindings.matches(data, "tui.select.up")) return move(-lastCols);
					if (keybindings.matches(data, "tui.select.down")) return move(lastCols);
					if (keybindings.matches(data, "tui.select.pageUp")) return move(-lastCols * lastRows);
					if (keybindings.matches(data, "tui.select.pageDown")) return move(lastCols * lastRows);
					if (matchesKey(data, Key.left)) return move(-1);
					if (matchesKey(data, Key.right)) return move(1);
					if (matchesKey(data, Key.backspace)) {
						query = query.slice(0, -1);
						selected = 0;
						tui.requestRender();
						return;
					}
					if (/^[a-z0-9.]$/i.test(data)) {
						query += data.toLowerCase();
						selected = 0;
						tui.requestRender();
					}
				},
				invalidate() {},
			};
		});
	} finally {
		closed = true;
		for (const id of sent) write(kittyDelete(id));
	}
}

/**
 * /icon's no-argument pick: a look (or automatic), then a color or "keep color". Drawn when the
 * terminal can, else pi's select. Undefined when cancelled or there's nothing to pick from.
 * Shared by botsun-owner's /icon and session-icon's (the one without Botsun).
 */
export async function pickIcon(ctx: ExtensionContext, catalog: IconCatalog | null | undefined, current?: { look: string | null; color: string | null }): Promise<{ kind: "clear" } | { kind: "set"; look: string; color?: string } | undefined> {
	if (!catalog) {
		ctx.ui.notify("Botsun hasn't sent its icons yet", "info");
		return;
	}
	if (typeof ctx.ui.select !== "function") {
		ctx.ui.notify("usage: /icon <look> [color]", "info");
		return;
	}
	const looks = looksOf(catalog);
	// Drawn when the terminal can: each look in the color it would keep, then the look in each color.
	if (ctx.mode === "tui" && typeof ctx.ui.custom === "function" && canDrawIcons()) {
		const sessionColor = process.env.PI_SESSION_COLOR;
		const keep = current?.color && catalog.colors.includes(current.color) ? current.color
			: sessionColor && catalog.colors.includes(sessionColor) ? sessionColor
			: catalog.colors.includes("gray") ? "gray" : catalog.colors[0];
		const lookItems: PickItem[] = [...looks.map((l) => ({ value: l, label: labelOf(catalog, l), look: l, color: keep })), { value: "automatic", label: "automatic" }];
		const look = await pickDrawn(ctx, "Session icon", lookItems, current?.look ?? undefined);
		if (look === undefined) return;
		if (look === "automatic") return { kind: "clear" };
		const colorItems: PickItem[] = [...catalog.colors.map((c) => ({ value: c, label: c, look, color: c })), { value: "keep color", label: "keep color", look, color: keep }];
		const color = await pickDrawn(ctx, `Icon color: ${labelOf(catalog, look)}`, colorItems, keep);
		if (color === undefined) return;
		if (color === "keep color") return { kind: "set", look };
		return { kind: "set", look, color };
	}
	const called = new Map(looks.map((l) => [labelOf(catalog, l), l]));
	const picked = await ctx.ui.select("Session icon", [...called.keys(), "automatic"]);
	if (picked === undefined) return;
	if (picked === "automatic") return { kind: "clear" };
	const look = called.get(picked) ?? picked;
	const color = await ctx.ui.select("Icon color", [...catalog.colors, "keep color"]);
	if (color === undefined) return;
	if (color === "keep color") return { kind: "set", look };
	return { kind: "set", look, color };
}
