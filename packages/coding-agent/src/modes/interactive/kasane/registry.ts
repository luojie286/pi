import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type SessionInfo, SessionManager } from "../../../core/session-manager.ts";

export function canonical(path: string) {
	// Pi assigns session paths before it writes the first assistant message.
	const absolute = resolve(path);
	// The custom directory itself can be new. Resolve the nearest existing
	// ancestor without creating directories for an empty conversation.
	let parent = absolute;
	const missing: string[] = [];
	while (!existsSync(parent) && dirname(parent) !== parent) {
		missing.unshift(basename(parent));
		parent = dirname(parent);
	}
	const real = join(realpathSync.native(parent), ...missing);
	return process.platform === "win32" ? real.toLowerCase() : real;
}

export class Project {
	readonly cwd: string;
	readonly dir?: string;
	private readonly root: string;
	private readonly persist: boolean;

	constructor(first: SessionManager) {
		this.cwd = first.getCwd();
		this.root = canonical(this.cwd);
		this.dir = first.isPersisted() ? first.getSessionDir() : undefined;
		this.persist = first.isPersisted();
	}

	create() {
		return this.persist ? SessionManager.create(this.cwd, this.dir) : SessionManager.inMemory(this.cwd);
	}

	async history() {
		if (!this.persist) return [];
		const entries = await SessionManager.list(this.cwd, this.dir);
		return entries.filter((info) => {
			try {
				return !!info.cwd && canonical(info.cwd) === this.root;
			} catch {
				return false;
			}
		});
	}

	open(info: Pick<SessionInfo, "path" | "id" | "cwd">) {
		if (!this.persist || !existsSync(info.path) || canonical(info.cwd) !== this.root)
			throw new Error("Cannot read this project's history");
		// Validate again after listing. SessionManager.open otherwise creates a new
		// history for missing paths or may migrate the wrong project's file.
		const header = SessionManager.peekHeader(info.path);
		if (!header?.cwd || canonical(header.cwd) !== this.root || header.id !== info.id)
			throw new Error("The session file changed");
		const manager = SessionManager.open(info.path, this.dir);
		if (canonical(manager.getCwd()) !== this.root || manager.getSessionId() !== info.id)
			throw new Error("Session identity does not match");
		return manager;
	}
}

export interface Identity {
	id: string;
	file?: string;
	generation: number;
}

export class Registry<T extends Identity> {
	readonly tabs = new Map<string, T>();
	private recent: string[] = [];
	private generation = 0;
	activeId?: string;
	get active() {
		return this.activeId ? this.tabs.get(this.activeId) : undefined;
	}
	identify(manager: SessionManager): Identity {
		const path = manager.getSessionFile();
		return { id: manager.getSessionId(), file: path ? canonical(path) : undefined, generation: ++this.generation };
	}
	find({ id, file }: Identity) {
		return this.tabs.get(id) ?? (file ? [...this.tabs.values()].find((tab) => tab.file === file) : undefined);
	}
	current(tab: Identity) {
		return this.tabs.get(tab.id)?.generation === tab.generation;
	}
	activate(tab: T) {
		this.activeId = tab.id;
		this.recent = [tab.id, ...this.recent.filter((id) => id !== tab.id)];
	}
	previous(except: T, available: (tab: T) => boolean) {
		for (const id of this.recent) {
			const tab = this.tabs.get(id);
			if (tab && tab !== except && available(tab)) return tab;
		}
		return undefined;
	}
	remove(tab: T) {
		if (!this.current(tab)) return;
		this.tabs.delete(tab.id);
		this.recent = this.recent.filter((id) => id !== tab.id);
		if (this.activeId === tab.id) this.activeId = undefined;
	}
}
