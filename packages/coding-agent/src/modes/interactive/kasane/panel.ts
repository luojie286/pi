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
	readOnly: boolean;
	active: boolean;
}

export type Action =
	| { kind: "dismiss" | "add" }
	| { kind: "rename"; id: string; value: string }
	| { kind: "activate" | "abort" | "remove" | "readOnly"; id: string };

interface PanelOptions {
	keys: KeybindingsManager;
	rows: () => Row[];
	height: () => number;
	dispatch: (action: Action) => void;
	foreground?: () => string;
	notice?: () => string | undefined;
}

export function clean(value: string) {
	return replaceControlCharacters(value).replace(/\s+/gu, " ").trim();
}

function column(text: string, width: number) {
	const part = truncateToWidth(clean(text), width);
	return part + " ".repeat(Math.max(0, width - visibleWidth(part)));
}

type Entry =
	| { mode: "search" | "rename"; input: Input; id?: string }
	| { mode: "title"; input: Input; submit: (value: string) => void };

export class Panel implements Component {
	private readonly options: PanelOptions;
	private selection?: string;
	private filter = "";
	private entry?: Entry;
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

	/** Prompt for a manager title (used after picking a session in the add flow). */
	promptTitle(placeholder: string, submit: (value: string) => void) {
		this.confirmation = undefined;
		const input = new Input({ prompt: "Manager title › ", placeholder });
		input.focused = true;
		this.entry = { mode: "title", input, submit };
	}

	invalidate() {
		this.entry?.input.invalidate();
	}

	private filtered(rows: Row[]) {
		const query = this.filter.toLowerCase();
		const matching = query ? rows.filter((row) => row.title.toLowerCase().includes(query)) : rows;
		if (!matching.some((row) => row.id === this.selection)) this.selection = matching[0]?.id;
		return matching;
	}

	handleInput(data: string) {
		const { keys, dispatch } = this.options;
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
				if (entry.mode === "title") {
					entry.submit(value);
					return;
				}
				if (value && entry.id) dispatch({ kind: "rename", value, id: entry.id });
			} else {
				entry.input.handleInput(data);
				if (entry.mode === "search") this.filter = entry.input.getValue();
			}
			return;
		}
		const rows = this.filtered(this.options.rows());
		const id = this.selection;
		const index = rows.findIndex((row) => row.id === id);
		const move = keys.matches(data, "tui.select.down") ? 1 : keys.matches(data, "tui.select.up") ? -1 : 0;
		if (move && rows.length) {
			this.selection = rows[(index + move + rows.length) % rows.length]?.id;
			return;
		}
		if (id && keys.matches(data, "tui.select.confirm")) return dispatch({ kind: "activate", id });
		if (keys.matches(data, "app.kasane.search")) this.begin("search", "search", this.filter);
		else if (keys.matches(data, "app.kasane.add")) dispatch({ kind: "add" });
		else if (id) {
			if (keys.matches(data, "app.kasane.rename")) this.begin("rename", "rename title", rows[index].title);
			else if (keys.matches(data, "app.kasane.abort")) dispatch({ kind: "abort", id });
			else if (keys.matches(data, "app.kasane.remove") || keys.matches(data, "tui.editor.deleteCharForward"))
				dispatch({ kind: "remove", id });
			else if (keys.matches(data, "app.kasane.readOnly")) dispatch({ kind: "readOnly", id });
		}
	}

	private begin(mode: "search" | "rename", prompt: string, value = "") {
		const input = new Input({ prompt: `${prompt} › ` });
		input.setValue(value);
		input.focused = true;
		this.entry = { mode, input, id: this.selection };
	}

	render(width: number) {
		const { keys } = this.options;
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
		const rows = this.filtered(all);
		const foreground = this.options.foreground?.() ?? all.find((r) => r.active)?.title ?? "";
		const lines = [
			line(theme.fg("accent", theme.bold(`Kasane · ${all.length} sessions · ${summary(all.map((r) => r.status))}`))),
			line(
				`${foreground ? `Foreground: ${clean(foreground)}` : ""}${this.filter ? `   search  ${this.filter}` : ""}`,
			),
		];
		const notice = this.options.notice?.();
		if (notice) lines.push(...wrapTextWithAnsi(clean(notice), w).map((text) => line(theme.fg("warning", text))));
		const count = Math.max(1, Math.floor(this.options.height() * 0.9) - lines.length - 4);
		const cursor = rows.findIndex((r) => r.id === this.selection);
		const offset = Math.max(0, Math.min(rows.length - count, cursor - Math.floor(count / 2)));
		const details = w >= 78 ? 20 : 0;
		const model = w >= 44 ? 15 : 0;
		const statusWidth = w >= 62 ? 22 : 12;
		const name = Math.max(2, w - 4 - statusWidth - model - details);
		for (const row of rows.slice(offset, offset + count)) {
			const marker = `${row.active ? "*" : " "}${row.readOnly ? "R" : row.status.unread ? "+" : " "}`;
			let text = `${marker} ${column(row.title, name)} ${column(label(row.status), statusWidth)}`;
			if (model) text += ` ${column(row.model, model - 1)}`;
			if (details) text += ` ${column(row.status.activity, details - 1)}`;
			lines.push(line(row.id === this.selection ? theme.inverse(text) : text));
		}
		if (!rows.length) lines.push(line("No sessions in the list · press A to add"));
		lines.push(line(theme.fg("dim", "─".repeat(w))));
		if (this.entry) lines.push(...this.entry.input.render(w).map(line));
		else {
			lines.push(line(`↑↓ select · Enter open · ${key("app.kasane.search")} search · Esc back`));
			lines.push(
				...wrapTextWithAnsi(
					`${key("app.kasane.add")} add  ${key("app.kasane.rename")} rename  ${key("app.kasane.readOnly")} read-only  ${key("app.kasane.abort")} interrupt  ${key("app.kasane.remove")}/Delete remove`,
					w,
				).map(line),
			);
		}
		return lines;
	}
}
