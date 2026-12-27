import {
	type Component,
	Input,
	replaceControlCharacters,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { theme } from "../theme/theme.ts";
import { label, type Status, summary } from "./status.ts";

export interface Row {
	id: string;
	title: string;
	model: string;
	status: Status;
	writer: boolean;
	active: boolean;
}

export type Action =
	| { kind: "dismiss" | "history" }
	| { kind: "create" | "document"; value: string }
	| { kind: "rename"; id: string; value: string }
	| { kind: "activate" | "abort" | "close" | "writer"; id: string };

interface PanelOptions {
	keys: KeybindingsManager;
	rows: () => Row[];
	height: () => number;
	dispatch: (action: Action) => void;
	history?: boolean;
}

export function clean(value: string) {
	return replaceControlCharacters(value).replace(/\s+/gu, " ").trim();
}

function column(text: string, width: number) {
	const part = truncateToWidth(clean(text), width);
	return part + " ".repeat(Math.max(0, width - visibleWidth(part)));
}

export class Panel implements Component {
	private readonly options: PanelOptions;
	private selection?: string;
	private filter = "";
	private entry?: { mode: "search" | "rename" | "document" | "create"; input: Input; id?: string };
	private confirmation?: { message: string; accept: () => void };

	constructor(options: PanelOptions) {
		this.options = options;
		const rows = options.rows();
		this.selection = (rows.find((r) => r.active) ?? rows[0])?.id;
	}

	confirm(message: string, accept: () => void) {
		this.entry = undefined;
		this.confirmation = { message, accept };
	}

	invalidate() {
		this.entry?.input.invalidate();
	}

	private filtered() {
		const rows = this.options.rows().filter((r) => r.title.toLowerCase().includes(this.filter.toLowerCase()));
		if (!rows.some((row) => row.id === this.selection)) this.selection = rows[0]?.id;
		return rows;
	}

	handleInput(data: string) {
		const { keys, dispatch, history } = this.options;
		if (keys.matches(data, "tui.select.cancel")) return dispatch({ kind: "dismiss" });
		if (this.confirmation) {
			if (keys.matches(data, "app.kasane.accept")) this.confirmation.accept();
			return;
		}
		const entry = this.entry;
		if (entry) {
			if (keys.matches(data, "tui.select.confirm")) {
				const value = clean(entry.input.getValue());
				this.entry = undefined;
				if (entry.mode === "search") return;
				if (entry.mode === "rename") {
					if (value && entry.id) dispatch({ kind: "rename", value, id: entry.id });
				} else if (value || entry.mode === "create") dispatch({ kind: entry.mode, value });
			} else {
				entry.input.handleInput(data);
				if (entry.mode === "search") this.filter = entry.input.getValue();
			}
			return;
		}
		const rows = this.filtered();
		const id = this.selection;
		const index = rows.findIndex((row) => row.id === id);
		const move = keys.matches(data, "tui.select.down") ? 1 : keys.matches(data, "tui.select.up") ? -1 : 0;
		if (move && rows.length) {
			this.selection = rows[(index + move + rows.length) % rows.length]?.id;
			return;
		}
		if (id && keys.matches(data, "tui.select.confirm")) return dispatch({ kind: "activate", id });
		if (keys.matches(data, "app.kasane.search")) this.begin("search", "search", this.filter);
		else if (!history) {
			if (keys.matches(data, "app.kasane.create")) this.begin("create", "new session");
			else if (keys.matches(data, "app.kasane.history")) dispatch({ kind: "history" });
			else if (keys.matches(data, "app.kasane.document"))
				this.begin("document", "new session referencing a project file");
			else if (id) {
				if (keys.matches(data, "app.kasane.rename")) this.begin("rename", "rename", rows[index].title);
				else if (keys.matches(data, "app.kasane.abort")) dispatch({ kind: "abort", id });
				else if (keys.matches(data, "app.kasane.close")) dispatch({ kind: "close", id });
				else if (keys.matches(data, "app.kasane.writer")) dispatch({ kind: "writer", id });
			}
		}
	}

	private begin(mode: "search" | "rename" | "create" | "document", prompt: string, value = "") {
		const input = new Input({ prompt: `${prompt} › ` });
		input.setValue(value);
		input.focused = true;
		this.entry = { mode, input, id: this.selection };
	}

	render(width: number) {
		const { history, keys } = this.options;
		const w = Math.max(1, width - 2);
		const key = (action: Parameters<KeybindingsManager["getKeys"]>[0]) =>
			keys.getKeys(action)[0]?.toUpperCase() ?? "-";
		const line = (s: string) => ` ${truncateToWidth(s, w)}`;
		if (this.confirmation)
			return [
				line(theme.fg("warning", "Kasane · confirm")),
				...wrapTextWithAnsi(clean(this.confirmation.message), w).map(line),
				line(`${key("app.kasane.accept")} confirm · Esc cancel`),
			];
		const all = this.options.rows();
		const rows = this.filtered();
		const owner = all.find((r) => r.writer);
		const lines = [
			line(
				theme.fg(
					"accent",
					theme.bold(
						history
							? "Kasane · project history"
							: `Kasane · ${all.length} sessions · ${summary(all.map((r) => r.status))}`,
					),
				),
			),
			line(
				history
					? `${rows.length} total · rename or delete with /resume`
					: `writer  ${clean(owner?.title ?? "none")}${this.filter ? `   search  ${this.filter}` : ""}`,
			),
		];
		const count = Math.max(1, Math.floor(this.options.height() * 0.9) - 6);
		const cursor = rows.findIndex((r) => r.id === this.selection);
		const offset = Math.max(0, Math.min(rows.length - count, cursor - Math.floor(count / 2)));
		const details = w >= 62 ? 20 : 0;
		const model = w >= 40 ? 15 : 0;
		const name = Math.max(2, w - model - details - 15);
		for (const row of rows.slice(offset, offset + count)) {
			const marker = `${row.active ? "*" : " "}${row.writer ? "W" : row.status.unread ? "+" : " "}`;
			let text = `${marker} ${column(row.title, name)} ${column(label(row.status), 10)}`;
			if (model) text += ` ${column(row.model, model - 1)}`;
			if (details) text += ` ${column(row.status.activity, details - 1)}`;
			lines.push(line(row.id === this.selection ? theme.inverse(text) : text));
		}
		if (!rows.length) lines.push(line("No matching sessions"));
		lines.push(line(theme.fg("dim", "─".repeat(w))));
		if (this.entry) lines.push(...this.entry.input.render(w).map(line));
		else {
			lines.push(line(`↑↓ select · Enter open · ${key("app.kasane.search")} search · Esc back`));
			if (!history)
				lines.push(
					...wrapTextWithAnsi(
						`${key("app.kasane.create")} new  ${key("app.kasane.rename")} rename  ${key("app.kasane.history")} history  ${key("app.kasane.document")} reference file  ${key("app.kasane.writer")} writer  ${key("app.kasane.abort")} abort  ${key("app.kasane.close")} close`,
						w,
					).map(line),
				);
		}
		return lines;
	}
}
