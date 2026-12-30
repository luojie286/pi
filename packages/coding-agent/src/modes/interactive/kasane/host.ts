import { existsSync } from "node:fs";
import {
	isKeyRelease,
	type KeyId,
	matchesKey,
	type OverlayHandle,
	ProcessTerminal,
	type Terminal,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { AgentSessionRuntime, CreateAgentSessionRuntimeFactory } from "../../../core/agent-session-runtime.ts";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { type SessionInfo, SessionManager } from "../../../core/session-manager.ts";
import { getPathComparisonKey } from "../../../utils/paths.ts";
import type { InteractiveModeOptions } from "../interactive-mode.ts";
import { type LockBackend, LockTable, MemoryLockBackend } from "./locks.ts";
import { checkSessionAvailability, type ManifestEntry, ManifestStore } from "./manifest.ts";
import { type Action, clean, Panel, type Row } from "./panel.ts";
import { createChild, Tab } from "./pi-adapter.ts";
import { canonical, type Identity, Project, Registry } from "./registry.ts";
import { initialStatus, reduceStatus, type Status, summary, type Update } from "./status.ts";
import { TerminalGate } from "./terminal-gate.ts";
import { readOnly as readOnlyFilter } from "./write-policy.ts";

export function shouldUseKasane(mode: string, tuiMode?: string) {
	return (
		process.env.PI_KASANE === "1" &&
		mode === "interactive" &&
		tuiMode !== "regular" &&
		!!process.stdin.isTTY &&
		!!process.stdout.isTTY
	);
}

export function availableKeys(keys: KeybindingsManager, extensions: KeyId[]) {
	const occupied = new Set(extensions);
	for (const [action, value] of Object.entries(keys.getEffectiveConfig())) {
		if (action.startsWith("app.kasane.") || !value) continue;
		for (const key of [value].flat()) occupied.add(key);
	}
	return keys.getKeys("app.kasane.toggle").filter((key) => !occupied.has(key));
}

class OperationTimeoutError extends Error {}

// Covers tool cancellation, extension teardown and credential flushes. A timeout
// never implies the process stopped.
async function bounded(operation: Promise<void>, ms = 10_000) {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new OperationTimeoutError("The operation did not finish in time. Try closing again")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Track whether a task has already settled so failed promises are never treated as late completions. */
function trackSettled(task: Promise<unknown>) {
	let settled = false;
	void task.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	return () => settled;
}

/**
 * Single-process task session manager. Persisted manifest entries own titles and
 * order; runtimes are created on demand and keep running in the background once
 * started. At most one unmanaged (temporary) session lives at a time, in the foreground.
 */
/** Build a separate branched SessionManager from source without mutating the running source instance. */
function createForkedManager(source: SessionManager, targetLeafId: string | null): SessionManager {
	if (source.isPersisted()) {
		const file = source.getSessionFile();
		if (!file || !existsSync(file)) {
			throw new Error("This session has not been saved yet. Send a message before cloning or forking it.");
		}
		const dir = source.getSessionDir();
		if (!targetLeafId) {
			const created = SessionManager.create(source.getCwd(), dir);
			created.newSession({ parentSession: file });
			return created;
		}
		const forked = SessionManager.open(file, dir);
		if (!forked.createBranchedSession(targetLeafId)) throw new Error("Failed to create forked session");
		return forked;
	}
	const freshHeader = SessionManager.inMemory(source.getCwd()).getHeader()!;
	const branch = targetLeafId ? source.getBranch(targetLeafId) : [];
	return SessionManager.inMemory(source.getCwd(), undefined, [freshHeader, ...branch]);
}

export class KasaneHost {
	private readonly registry = new Registry<Tab>();
	private readonly manifest: ManifestStore;
	private readonly lockBackend: LockBackend = new MemoryLockBackend();
	private readonly readOnly = new Set<string>();
	private readonly openingFiles = new Map<string, "opening" | "closing">();
	private readonly pending = new Map<string, Promise<void>>();
	private readonly pendingManifestChanges = new Set<Promise<void>>();
	private foregroundRequest?: string;
	private manifestIssue?: string;
	private readonly gate: TerminalGate;
	private readonly first: AgentSessionRuntime;
	private readonly factory: CreateAgentSessionRuntimeFactory;
	private readonly keys: KeybindingsManager;
	private readonly project: Project;
	private readonly agentDir: string;
	private readonly done = Promise.withResolvers<void>();
	private readonly device: Terminal;
	private overlay?: { panel: Panel; handle: OverlayHandle };
	private quitting = false;
	private quitRequested = false;
	private quitFinished = false;
	private quitTimedOut = false;
	private autoQuitTimer?: NodeJS.Timeout;
	private readonly closeTimeoutMs: number;
	private refreshTimer?: NodeJS.Timeout;
	private readonly queue: Array<() => void> = [];
	private dispatching = false;
	private editorReleased?: Promise<void>;

	constructor(
		first: AgentSessionRuntime,
		factory: CreateAgentSessionRuntimeFactory,
		device: Terminal = new ProcessTerminal(),
		options: { closeTimeoutMs?: number } = {},
	) {
		this.first = first;
		this.factory = factory;
		this.closeTimeoutMs = options.closeTimeoutMs ?? 10_000;
		this.project = new Project(first.session.sessionManager);
		this.agentDir = first.services.agentDir;
		this.manifest = new ManifestStore(this.project.cwd, { agentDir: this.agentDir });
		this.keys = KeybindingsManager.create(this.agentDir);
		this.device = device;
		this.gate = new TerminalGate(device, (data) => this.route(data));
	}

	async run(options: InteractiveModeOptions) {
		try {
			// Startup recovery: load manifest before attaching the command-line session
			// so a startup session that is already listed maps to its manifest entry.
			await this.refreshManifest();
			this.gate.start();
			const firstFile = this.first.session.sessionManager.getSessionFile();
			const entry = firstFile ? this.entryForFile(canonical(firstFile)) : undefined;
			this.attach(
				this.first,
				this.registry.identify(this.first.session.sessionManager),
				options,
				false,
				entry?.title,
			);
			if (this.manifestIssue) this.warn(this.manifestIssue);
			await this.done.promise;
		} finally {
			clearTimeout(this.refreshTimer);
			this.gate.stop();
		}
	}

	// Only synchronous state transitions are serialized. Slow factory calls,
	// user confirmations and disposal all come back through dispatch.
	private dispatch(action: () => void) {
		this.queue.push(action);
		if (this.dispatching) return;
		this.dispatching = true;
		try {
			while (this.queue.length) {
				const next = this.queue.shift();
				if (this.quitting) continue;
				try {
					next?.();
				} catch (error) {
					this.warn(error);
				}
			}
		} finally {
			this.dispatching = false;
		}
	}

	private warn(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		const active = this.registry.active;
		if (active) {
			this.dismiss();
			active.mode.showWarning(clean(message));
		} else if (!this.quitting) {
			this.done.reject(new Error(`${message}. Restart Pi and restore history with /resume`));
		}
	}

	private route(data: string) {
		if (this.quitting) {
			if (this.quitTimedOut && this.keys.matches(data, "app.clear")) this.forceQuit();
			return true;
		}
		const tab = this.registry.active;
		if (!tab) {
			if (this.quitRequested || this.quitTimedOut) {
				if (this.keys.matches(data, "app.exit")) void this.quit();
				else if (this.quitTimedOut && this.keys.matches(data, "app.clear")) this.forceQuit();
			}
			return true;
		}
		if (tab.status.phase === "closing") {
			// Closing after a timed-out quit: keep exit keys working instead of swallowing all input.
			if (this.keys.matches(data, "app.exit")) void this.quit();
			else if (this.quitTimedOut && this.keys.matches(data, "app.clear")) this.forceQuit();
			return true;
		}
		const paste = data.startsWith("\x1b[200~");
		if (!paste && isKeyRelease(data)) return !!this.overlay;
		if (
			!paste &&
			this.keys.matches(data, "app.kasane.toggle") &&
			tab.toggleKeys.some((key) => matchesKey(data, key))
		) {
			if (this.overlay) this.dismiss();
			else this.panel();
			tab.mode.refreshView("input");
			return true;
		}
		if (this.overlay) {
			// The panel is keyboard-only. Pointer motion must not schedule a frame for every cell.
			if (data.startsWith("\x1b[<") || data.startsWith("\x1b[M")) return true;
			this.overlay.panel.handleInput(data);
			// A handoff already paints the new view synchronously.
			if (this.registry.active === tab) tab.mode.refreshView("input");
			return true;
		}
		return false;
	}

	private attach(
		runtime: AgentSessionRuntime,
		identity: Identity,
		options: InteractiveModeOptions,
		child: boolean,
		managerTitle?: string,
	) {
		const terminal = this.gate.createView();
		const tab: Tab = new Tab(identity, runtime, terminal, options, {
			child,
			footer: { invalidate() {}, render: (width) => [truncateToWidth(this.footer(tab), width)] },
			update: (event) => this.update(tab, event),
			command: (text) => this.command(tab, text),
			beginSessionSelection: () => {
				this.foregroundRequest = undefined;
			},
			resume: (info) => this.dispatch(() => this.openFromResume(info)),
			forkEntry: (entryId, selectedText) => this.dispatch(() => this.forkEntry(tab, entryId, selectedText)),
			deleteBlockReason: (path) => {
				const file = canonical(path);
				// Include closing runtimes: their SessionManager still owns the file until dispose() finishes.
				if (this.knownTabForFile(file) || this.openingFiles.has(file)) {
					return "This session is open in Kasane (or still closing). Switch away or remove it from the manager first";
				}
				return undefined;
			},
			renameOpenSession: (path, name) => {
				const file = canonical(path);
				const target = this.knownTabForFile(file);
				if (target && target.status.phase !== "closing") {
					target.session.setSessionName(name);
					return true;
				}
				if (target || this.openingFiles.has(file)) {
					this.warn("The session is opening or closing, try again shortly");
					// Handled here: do not let /resume fall back to opening and writing the file itself.
					return true;
				}
				return false;
			},
			shortcuts: (keys) => {
				this.keys.reload();
				tab.toggleKeys = availableKeys(this.keys, keys);
				if (!tab.toggleKeys.length)
					tab.mode.showWarning(
						"The session shortcut conflicts or is disabled. Use /kasane or rebind app.kasane.toggle",
					);
			},
			close: (fromSignal) => {
				if (fromSignal) void this.quit();
				else this.dispatch(() => this.requestQuit());
			},
			edit: async (run) => {
				const released = Promise.withResolvers<void>();
				this.editorReleased = released.promise;
				try {
					return await this.gate.edit(terminal, run);
				} finally {
					// The editor's caller restarts its TUI in its own finally.
					// Let that happen before dispatching a delayed activation.
					setImmediate(() => {
						this.editorReleased = undefined;
						released.resolve();
					});
				}
			},
			restore: () => this.gate.stop(),
		});
		tab.managerTitle = managerTitle;
		tab.session.setToolLocks(new LockTable({ cwd: this.project.cwd, backend: this.lockBackend }));
		if (identity.file && this.readOnly.has(identity.file)) tab.session.setToolFilter(readOnlyFilter);
		tab.toggleKeys = availableKeys(this.keys, []);
		this.registry.tabs.set(tab.id, tab);
		try {
			this.activate(tab);
		} catch (error) {
			this.failed(tab, error);
		}
		return tab;
	}

	private update(tab: Tab, event: Update) {
		if (!this.registry.current(tab) || tab.status.phase === "closing") return;
		const next = reduceStatus(tab.status, event, this.registry.active !== tab, Date.now());
		if (next === tab.status && event.type !== "session_info_changed") return;
		tab.status = next;
		if (this.refreshTimer || this.quitting) return;
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.registry.active?.mode.refreshView();
		}, 200);
	}

	private footer(current: Tab) {
		const toggle = current.toggleKeys[0]?.toUpperCase() ?? "/kasane";
		return `${clean(current.title)} · ${summary(this.rows().map((r) => r.status))} · ${toggle} manager`;
	}

	private activate(tab: Tab) {
		const old = this.registry.active;
		if (!this.registry.current(tab) || tab.status.phase === "closing")
			throw new Error("The target session is closed");
		this.dismiss();
		if (old === tab) return;
		this.gate.handoff(
			tab.terminal,
			() => old?.mode.pauseView(),
			() => {
				try {
					tab.mount((error) => this.dispatch(() => this.failed(tab, error)));
				} catch (error) {
					tab.mode.pauseView();
					throw error;
				}
			},
			() => {
				try {
					old?.mode.resumeView();
				} catch (error) {
					this.gate.stop();
					this.done.reject(new Error(`Terminal restore failed. Restart and restore with /resume. ${error}`));
				}
			},
		);
		this.registry.activate(tab);
		tab.status = { ...tab.status, unread: false };
		if (old && old !== tab && !(old.file && this.entryForFile(old.file))) {
			// Temporary sessions live only while in the foreground; switching away replaces them.
			this.destroyTab(old);
		}
		tab.mode.refreshView();
	}

	private destroyTab(tab: Tab) {
		this.closeTab(tab);
	}

	private closeTab(tab: Tab) {
		if (!this.registry.current(tab) || tab.status.phase === "closing") return;
		tab.status = { ...tab.status, phase: "closing" };
		void this.trackDisposal(tab, tab.dispose()).catch((error) => {
			if (!this.quitting) this.warn(error);
		});
	}

	/** Remove a closing tab from the registry once disposal finishes, even if an earlier wait timed out. */
	private trackDisposal(tab: Tab, disposal: Promise<void>): Promise<void> {
		return disposal.then(() => {
			this.registry.remove(tab);
			if (!this.quitting) this.registry.active?.mode.refreshView();
		});
	}

	private failed(tab: Tab, error: unknown) {
		if (!this.registry.current(tab)) return;
		const fallback = this.registry.previous(tab, (t) => t.status.phase !== "closing");
		if (this.registry.active === tab && fallback) this.activate(fallback);
		tab.status = { ...tab.status, phase: "closing" };
		this.registry.remove(tab);
		if (fallback || this.registry.active) {
			void bounded(tab.dispose()).catch((e) => this.warn(e));
			this.warn(error);
		} else {
			void tab
				.dispose()
				.finally(() => this.done.reject(error))
				.catch(() => {});
		}
	}

	private entryForFile(file: string) {
		return this.manifest.entries.find((entry) => getPathComparisonKey(entry.sessionFile) === file);
	}

	private tabForFile(file?: string) {
		if (!file) return undefined;
		return [...this.registry.tabs.values()].find((tab) => tab.file === file && tab.status.phase !== "closing");
	}

	/** Like tabForFile, but also returns closing runtimes that have not finished disposal yet. */
	private knownTabForFile(file?: string) {
		if (!file) return undefined;
		return [...this.registry.tabs.values()].find((tab) => tab.file === file);
	}

	private command(tab: Tab, text: string) {
		const [action] = text.split(/\s+/, 1);
		if (action === "/kasane") {
			this.dispatch(() => {
				if (tab !== this.registry.active) return;
				if (text.trim() === "/kasane") {
					if (this.overlay) this.dismiss();
					else this.panel();
				} else {
					this.warn("Usage: /kasane · /new for a temporary session · /resume to open history · /quit to quit");
				}
			});
			return true;
		}
		if (action === "/new" || action === "/resume" || action === "/clone" || action === "/fork") {
			this.dispatch(() => {
				if (tab !== this.registry.active) return;
				this.foregroundRequest = undefined;
				if (action === "/resume") tab.mode.showSessionSelector();
				else if (action === "/new") this.newTemporarySession();
				else if (action === "/clone") this.cloneSession(tab);
				else tab.mode.showUserMessageSelector();
			});
			return true;
		}
		if (action === "/import") {
			this.warn("Kasane does not import into a managed session. Use /resume or the manager panel");
			return true;
		}
		return false;
	}

	private newTemporarySession() {
		const manager = this.project.create();
		const file = manager.getSessionFile();
		const key = file ? canonical(file) : manager.getSessionId();
		this.startRuntime(manager, "new", key);
	}

	private cloneSession(tab: Tab) {
		const source = tab.session.sessionManager;
		const leafId = source.getLeafId();
		if (!leafId) {
			this.warn("Nothing to clone yet");
			return;
		}
		this.openForkedSession(source, leafId, undefined);
	}

	private forkEntry(tab: Tab, entryId: string, selectedText: string) {
		const selected = tab.session.sessionManager.getEntry(entryId);
		if (!selected) {
			this.warn("Invalid message for forking");
			return;
		}
		// Match native /fork (position "before"): branch before the chosen user message and prefill its text.
		this.openForkedSession(tab.session.sessionManager, selected.parentId, selectedText);
	}

	private openForkedSession(source: SessionManager, targetLeafId: string | null, draftText: string | undefined) {
		let manager: SessionManager;
		try {
			manager = createForkedManager(source, targetLeafId);
		} catch (error) {
			this.warn(error);
			return;
		}
		const file = manager.getSessionFile();
		const key = file ? canonical(file) : manager.getSessionId();
		// Clones/forks open as temporary foreground sessions and never auto-join the manager list.
		this.startRuntime(manager, "fork", key, {
			previousSessionFile: source.getSessionFile(),
			draftText,
		});
	}

	private startRuntime(
		manager: SessionManager,
		reason: "new" | "resume" | "fork",
		key: string,
		options?: { previousSessionFile?: string; draftText?: string },
	) {
		this.foregroundRequest = key;
		const identity = this.registry.identify(manager);
		this.openingFiles.set(key, "opening");
		this.registry.active?.mode.refreshView();
		const opening = createChild(this.factory, this.agentDir, manager, reason, options?.previousSessionFile)
			.then(
				async (runtime) => {
					await this.editorReleased;
					if (this.quitting || this.quitRequested || this.foregroundRequest !== key) {
						// Keep the file reserved until teardown finishes. A later selection can start it again after that.
						this.openingFiles.set(key, "closing");
						if (!this.quitting) this.registry.active?.mode.refreshView();
						await runtime.dispose().catch(() => {});
						return;
					}
					this.dispatch(() => {
						if (this.quitRequested) {
							void runtime.dispose().catch(() => {});
							return;
						}
						const duplicate = this.registry.find(identity);
						if (duplicate) {
							void runtime.dispose().catch((e) => this.warn(e));
							this.activate(duplicate);
							return;
						}
						try {
							const attached = this.attach(
								runtime,
								identity,
								{
									startupDiagnostics: [...runtime.diagnostics],
									modelFallbackMessage: runtime.modelFallbackMessage,
								},
								true,
								identity.file ? this.entryForFile(identity.file)?.title : undefined,
							);
							if (options?.draftText && this.registry.current(attached)) {
								attached.mode.previewDocument(options.draftText);
							}
						} catch (error) {
							void runtime.dispose().catch((e) => this.warn(e));
							throw error;
						}
					});
				},
				(error) => {
					if (!this.quitting && this.foregroundRequest === key) this.warn(error);
				},
			)
			.finally(() => {
				this.pending.delete(key);
				this.openingFiles.delete(key);
				if (this.foregroundRequest === key) this.foregroundRequest = undefined;
				this.registry.active?.mode.refreshView();
			});
		this.pending.set(key, opening);
	}

	private openManifestEntry(entry: ManifestEntry) {
		const file = getPathComparisonKey(entry.sessionFile);
		this.foregroundRequest = file;
		const live = this.tabForFile(file);
		if (live) {
			this.activate(live);
			return;
		}
		const opening = this.openingFiles.get(file);
		if (opening === "opening") return;
		if (opening === "closing" || this.knownTabForFile(file)) {
			this.warn("Session is still closing, try again shortly");
			return;
		}
		const availability = checkSessionAvailability(entry.sessionFile, entry.sessionId);
		if (!availability.available) {
			void this.refreshManifest();
			this.warn(availability.available ? "Session is unavailable" : availability.unavailableReason);
			return;
		}
		let manager: SessionManager;
		try {
			manager = this.project.open({
				path: entry.sessionFile,
				id: entry.sessionId,
				cwd: entry.cwd ?? this.project.cwd,
			});
		} catch (error) {
			this.warn(error);
			return;
		}
		this.startRuntime(manager, "resume", file);
	}

	private openFromResume(info: SessionInfo) {
		const file = canonical(info.path);
		this.foregroundRequest = file;
		const entry = this.entryForFile(file);
		if (entry) {
			this.openManifestEntry(entry);
			return;
		}
		const live = this.tabForFile(file);
		if (live) {
			this.activate(live);
			return;
		}
		const opening = this.openingFiles.get(file);
		if (opening === "opening") return;
		if (opening === "closing" || this.knownTabForFile(file)) {
			this.warn("Session is still closing, try again shortly");
			return;
		}
		let manager: SessionManager;
		try {
			manager = this.project.open(info);
		} catch (error) {
			this.warn(error);
			return;
		}
		this.startRuntime(manager, "resume", file);
	}

	/** Whether the manager panel overlay is currently open. */
	get panelOpen(): boolean {
		return this.overlay !== undefined;
	}

	/** Foreground session id (may be a temporary session not shown in rows()). */
	get foregroundSessionId(): string | undefined {
		return this.registry.active?.session.sessionId;
	}

	/** Status of the foreground runtime. */
	get foregroundStatus(): Status | undefined {
		return this.registry.active?.status;
	}

	rows(): Row[] {
		return this.manifest.entries.map((entry) => {
			// The manifest already resolves these paths on load or add. Painting must not query the disk.
			const file = getPathComparisonKey(entry.sessionFile);
			const tab = this.tabForFile(file);
			const opening = this.openingFiles.get(file);
			const status: Status = tab
				? tab.status
				: opening
					? { ...initialStatus(), phase: opening }
					: {
							...initialStatus(),
							phase: "not_started",
							unavailable: !entry.available,
							activity: entry.available ? "not started" : (entry.unavailableReason ?? "unavailable"),
						};
			return {
				id: file,
				title: entry.title,
				model: tab?.session.model?.id ?? "—",
				readOnly: this.readOnly.has(file),
				active: !!tab && tab === this.registry.active,
				status,
			};
		});
	}

	private dismiss() {
		this.overlay?.handle.hide();
		this.overlay = undefined;
	}

	private async refreshManifest() {
		try {
			await this.manifest.load();
			const count = this.manifest.invalidEntryCount;
			this.manifestIssue = count
				? `${count} invalid ${count === 1 ? "entry" : "entries"} hidden. Repair the list at ${this.manifest.path}.`
				: undefined;
		} catch (error) {
			this.manifestIssue = error instanceof Error ? error.message : String(error);
		}
	}

	private panel() {
		this.dismiss();
		const active = this.registry.active;
		if (!active) throw new Error("No active session");
		// Refresh availability flags (files can be deleted via /resume or externally).
		void this.refreshManifest().then(() => {
			if (this.overlay && this.registry.active === active) active.mode.refreshView();
		});
		const panel = new Panel({
			keys: this.keys,
			height: () => this.device.rows,
			rows: () => this.rows(),
			notice: () => this.manifestIssue,
			foreground: () => {
				const current = this.registry.active;
				if (!current) return "";
				return current.managerTitle ?? `${current.title} (temporary)`;
			},
			dispatch: (action) => {
				this.dispatch(() => this.act(action));
			},
		});
		this.overlay = { panel, handle: active.mode.showPanel(panel) };
		return panel;
	}

	private act(action: Action) {
		switch (action.kind) {
			case "dismiss":
				this.dismiss();
				return;
			case "add":
				this.dismiss();
				this.startAddFlow();
				return;
			case "activate": {
				const entry = this.entryForFile(action.id);
				if (!entry) return;
				this.dismiss();
				this.openManifestEntry(entry);
				return;
			}
			case "rename": {
				const entry = this.entryForFile(action.id);
				if (!entry) return;
				const live = this.tabForFile(action.id);
				this.saveManifestChange(this.manifest.rename(entry.sessionFile, action.value), (updated) => {
					if (live && this.registry.current(live)) live.managerTitle = updated.title;
					this.registry.active?.mode.refreshView();
				});
				return;
			}
			case "readOnly": {
				const entry = this.entryForFile(action.id);
				if (!entry) return;
				const file = action.id;
				const enable = !this.readOnly.has(file);
				if (enable) this.readOnly.add(file);
				else this.readOnly.delete(file);
				const live = this.tabForFile(file);
				if (live) live.session.setToolFilter(enable ? readOnlyFilter : undefined);
				this.registry.active?.mode.refreshView();
				return;
			}
			case "abort": {
				const live = this.tabForFile(action.id);
				if (live) void live.interrupt().catch((error) => this.warn(error));
				this.registry.active?.mode.refreshView();
				return;
			}
			case "remove": {
				const entry = this.entryForFile(action.id);
				if (entry) this.removeEntry(entry);
				return;
			}
		}
	}

	private removeEntry(entry: ManifestEntry) {
		const file = getPathComparisonKey(entry.sessionFile);
		const live = this.tabForFile(file);
		const isCurrent = !!live && live === this.registry.active;
		if (live) {
			if (isCurrent) {
				void live.interrupt().catch((error) => this.warn(error));
				live.managerTitle = undefined;
				// The session becomes a temporary session; clear its read-only tool filter with the flag.
				live.session.setToolFilter(undefined);
			} else {
				this.closeTab(live);
			}
		}
		this.readOnly.delete(file);
		this.saveManifestChange(this.manifest.remove(entry.sessionFile), () => {
			if (isCurrent) this.dismiss();
			this.registry.active?.mode.refreshView();
		});
	}

	private startAddFlow() {
		const active = this.registry.active;
		if (!active) return;
		if (!active.session.sessionManager.isPersisted()) {
			this.warn("Cannot add sessions in --no-session mode");
			return;
		}
		active.mode.pickSession({
			title: "Add Session to Kasane",
			filter: (info) => info.messageCount > 0 && !this.manifest.has(info.path),
			onSelect: (info) => {
				this.dispatch(() => {
					if (this.quitting) return;
					const suggestion = clean(info.name || info.firstMessage).slice(0, 60) || info.id.slice(-8);
					const panel = this.panel();
					panel.promptTitle(suggestion, (value) => {
						this.dispatch(() => {
							const title = value || suggestion;
							this.dismiss();
							this.saveManifestChange(
								this.manifest.add({ sessionFile: info.path, sessionId: info.id, title, cwd: info.cwd }),
								(entry) => {
									const live = this.tabForFile(getPathComparisonKey(entry.sessionFile));
									if (live) live.managerTitle = entry.title;
									this.panel();
								},
							);
						});
					});
				});
			},
		});
	}

	private saveManifestChange<T>(change: Promise<T>, onSaved: (value: T) => void) {
		// Track the whole change, including any async validation before the write enters the manifest queue.
		const task = change
			.then(
				(value) => {
					if (!this.quitRequested && !this.quitFinished) this.dispatch(() => onSaved(value));
				},
				(error: unknown) => {
					if (this.quitFinished) return;
					if (this.quitRequested) this.reportQuitIssue(error instanceof Error ? error.message : String(error));
					else this.warn(error);
				},
			)
			.finally(() => {
				this.pendingManifestChanges.delete(task);
			});
		this.pendingManifestChanges.add(task);
	}

	private confirm(message: string, accept: () => void) {
		this.panel().confirm(message, () => {
			this.dismiss();
			this.dispatch(accept);
		});
	}

	private requestQuit() {
		const risky = [...this.registry.tabs.values()].filter(
			(t) => t.status.phase !== "closing" && (t.busy() || t.mode.hasDraft),
		);
		if (!risky.length) {
			void this.quit();
			return;
		}
		const details = risky.map((t) => t.impact()).join(" / ");
		this.confirm(
			`Quit Pi? Unsent drafts are lost and running turns are interrupted. ${details}`,
			() => void this.quit(),
		);
	}

	/** Show a non-fatal quit notice without ever rejecting host.run() (even with no foreground tab left). */
	private reportQuitIssue(message: string) {
		const active = this.registry.active;
		if (!active) return;
		try {
			active.mode.showWarning(clean(message));
		} catch {}
	}

	async quit() {
		if (this.quitting || this.quitFinished) return;
		this.quitRequested = true;
		this.quitting = true;
		this.dismiss();
		let failed = false;
		const lateTasks: Promise<void>[] = [];
		try {
			await bounded(this.editorReleased ?? Promise.resolve(), this.closeTimeoutMs);
		} catch {
			failed = true;
		}
		const pendingTasks = [...this.pending.values(), ...this.pendingManifestChanges];
		const pendingSettled = pendingTasks.map(trackSettled);
		try {
			await bounded(
				Promise.allSettled(pendingTasks).then(() => {}),
				this.closeTimeoutMs,
			);
		} catch {
			failed = true;
			// Wait for late startup disposal and manifest writes before attempting to finish quitting again.
			pendingTasks.forEach((task, index) => {
				if (!pendingSettled[index]!()) lateTasks.push(task.catch(() => {}));
			});
		}
		const active = this.registry.active;
		const tabs = [...this.registry.tabs.values()].filter((t) => t !== active);
		if (active) tabs.push(active);
		for (const tab of tabs) {
			if (this.quitFinished) return;
			if (!this.registry.current(tab)) continue;
			tab.status = { ...tab.status, phase: "closing" };
			const disposal = this.trackDisposal(tab, tab.dispose());
			const isSettled = trackSettled(disposal);
			try {
				await bounded(disposal, this.closeTimeoutMs);
			} catch (error) {
				failed = true;
				// Only tasks still running after a timeout may trigger a late auto-continuation.
				// Already-rejected disposals never auto-retry (that would spin the microtask queue).
				if (error instanceof OperationTimeoutError && !isSettled()) {
					lateTasks.push(disposal.catch(() => {}));
				}
			}
		}
		if (this.quitFinished) return;
		if (!failed) {
			this.clearAutoQuitTimer();
			try {
				await this.device.drainInput();
			} catch {}
			this.quitRequested = false;
			this.quitFinished = true;
			this.done.resolve();
			return;
		}

		// A timeout resets quitting so exit keys work again. Only still-pending work is
		// watched; schedule any continuation on a timer (macrotask) so I/O and keys never starve.
		this.quitting = false;
		this.quitTimedOut = true;
		this.reportQuitIssue("Session cleanup is not finished. Press Ctrl+D to retry quitting or Ctrl+C to force quit");
		if (lateTasks.length > 0) {
			void Promise.allSettled(lateTasks).then(() => {
				if (this.quitFinished || !this.quitRequested || this.quitting) return;
				this.autoQuitTimer = setTimeout(() => {
					this.autoQuitTimer = undefined;
					if (this.quitFinished || !this.quitRequested || this.quitting) return;
					void this.quit();
				}, 200);
			});
		}
	}

	private clearAutoQuitTimer() {
		if (this.autoQuitTimer) {
			clearTimeout(this.autoQuitTimer);
			this.autoQuitTimer = undefined;
		}
	}

	/** Exit immediately without waiting for stuck runtime cleanup (Ctrl+C after a quit timeout). */
	forceQuit() {
		if (this.quitFinished) return;
		this.clearAutoQuitTimer();
		this.quitting = true;
		this.quitRequested = false;
		this.dismiss();
		for (const tab of [...this.registry.tabs.values()]) {
			try {
				tab.mode.stop("resume-hint");
			} catch {}
			this.registry.remove(tab);
		}
		try {
			this.gate.stop();
		} catch {}
		this.quitFinished = true;
		this.done.resolve();
	}
}
