import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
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
import type { SessionInfo } from "../../../core/session-manager.ts";
import type { InteractiveModeOptions } from "../interactive-mode.ts";
import { type Action, clean, Panel, type Row } from "./panel.ts";
import { createChild, Tab } from "./pi-adapter.ts";
import { canonical, type Identity, Project, Registry } from "./registry.ts";
import { initialStatus, label, reduceStatus, summary, type Update } from "./status.ts";
import { TerminalGate } from "./terminal-gate.ts";
import { WritePolicy } from "./write-policy.ts";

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

// The same timeout covers tool cancellation, extension teardown and credential
// flushes. A timeout never implies the process stopped or the writer is free.
async function bounded(operation: Promise<void>) {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("The turn has not exited; write access is kept. Try closing again")),
					10000,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export class KasaneHost {
	private readonly registry = new Registry<Tab>();
	private readonly policy = new WritePolicy();
	private readonly gate: TerminalGate;
	private readonly first: AgentSessionRuntime;
	private readonly factory: CreateAgentSessionRuntimeFactory;
	private readonly keys: KeybindingsManager;
	private readonly project: Project;
	private readonly agentDir: string;
	private readonly done = Promise.withResolvers<void>();
	private readonly pending = new Map<Identity, Promise<void>>();
	private readonly device: Terminal;
	private overlay?: { panel: Panel; handle: OverlayHandle };
	private quitting = false;
	private refreshTimer?: NodeJS.Timeout;
	private readonly queue: Array<() => void> = [];
	private dispatching = false;
	private editorReleased?: Promise<void>;

	constructor(
		first: AgentSessionRuntime,
		factory: CreateAgentSessionRuntimeFactory,
		device: Terminal = new ProcessTerminal(),
	) {
		this.first = first;
		this.factory = factory;
		this.project = new Project(first.session.sessionManager);
		this.agentDir = first.services.agentDir;
		this.keys = KeybindingsManager.create(this.agentDir);
		this.device = device;
		this.gate = new TerminalGate(device, (data) => this.route(data));
	}

	async run(options: InteractiveModeOptions) {
		try {
			this.gate.start();
			this.attach(this.first, this.registry.identify(this.first.session.sessionManager), options, false);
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
		if (active) active.mode.showWarning(clean(message));
		else this.done.reject(new Error(`${message}. Restart Pi and restore history with /resume`));
	}

	private route(data: string) {
		const tab = this.registry.active;
		if (!tab || this.quitting) return true;
		const paste = data.startsWith("\x1b[200~");
		if (!paste && isKeyRelease(data)) return !!this.overlay;
		if (
			!paste &&
			this.keys.matches(data, "app.kasane.toggle") &&
			tab.toggleKeys.some((key) => matchesKey(data, key))
		) {
			if (this.overlay) this.dismiss();
			else this.panel();
			return true;
		}
		if (this.overlay) {
			this.overlay.panel.handleInput(data);
			tab.mode.refreshView();
			return true;
		}
		return tab.status.phase === "closing";
	}

	private attach(
		runtime: AgentSessionRuntime,
		identity: Identity,
		options: InteractiveModeOptions,
		child: boolean,
		draft?: string,
	) {
		const terminal = this.gate.createView();
		const tab: Tab = new Tab(identity, runtime, terminal, options, {
			child,
			// Render from this view's identity. The registry changes only after
			// the first frame succeeds, so its active ID still points to the old tab.
			footer: { invalidate() {}, render: (width) => [truncateToWidth(this.footer(tab), width)] },
			update: (event) => this.update(tab, event),
			command: (text) => this.command(tab, text),
			resume: (info) => this.dispatch(() => this.open("", info)),
			deleteBlockReason: (path) => {
				const file = canonical(path);
				if (this.tabForFile(file) || this.isOpening(file)) {
					return "This session is still open. Close it with D in the session panel, then delete it with /resume";
				}
				return undefined;
			},
			renameOpenSession: (path, name) => {
				const file = canonical(path);
				const target = this.tabForFile(file);
				if (target && target.status.phase !== "closing") {
					target.session.setSessionName(name);
				} else if (target || this.isOpening(file)) {
					this.warn("The session is opening or closing, try again shortly");
				} else {
					return false;
				}
				return true;
			},
			shortcuts: (keys) => {
				this.keys.reload();
				tab.toggleKeys = availableKeys(this.keys, keys);
				if (!tab.toggleKeys.length)
					tab.mode.showWarning(
						"The session shortcut conflicts or is disabled. Use /kasane or rebind app.kasane.toggle",
					);
			},
			close: (all) => {
				if (all) void this.quit();
				else this.dispatch(() => this.requestClose(tab));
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
		tab.toggleKeys = availableKeys(this.keys, []);
		this.registry.tabs.set(tab.id, tab);
		try {
			this.policy.join(tab, !child);
			this.activate(tab);
			if (draft) tab.mode.previewDocument(draft);
		} catch (error) {
			this.failed(tab, error);
		}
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
		return `${clean(current.title)} · ${summary([...this.registry.tabs.values()].map((t) => t.status))} · ${toggle} sessions`;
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
		tab.mode.refreshView();
	}

	private failed(tab: Tab, error: unknown) {
		if (!this.registry.current(tab)) return;
		const fallback = this.registry.previous(tab, (t) => t.status.phase !== "closing");
		if (this.registry.active === tab && fallback) this.activate(fallback);
		if (fallback) {
			this.warn(error);
			this.close(tab);
		} else {
			void tab
				.dispose()
				.finally(() => this.done.reject(error))
				.catch(() => {});
		}
	}

	private tabForFile(file: string) {
		return [...this.registry.tabs.values()].find((tab) => tab.file === file);
	}

	private isOpening(file: string) {
		return [...this.pending.keys()].some((entry) => entry.file === file);
	}

	private command(tab: Tab, text: string) {
		const [action] = text.split(/\s+/, 1);
		if (action === "/kasane" || action === "/new" || action === "/resume") {
			this.dispatch(() => {
				if (tab !== this.registry.active) return;
				if (text === "/kasane") this.panel();
				else if (text === "/kasane quit") this.confirmQuit();
				else if (action === "/resume") tab.mode.showSessionSelector();
				else if (action === "/new" || /^\/kasane\s+new(?:\s|$)/.test(text))
					this.open(text.replace(/^\/(?:kasane\s+)?new\s*/, ""));
				else this.warn("Usage: /kasane · /kasane new <name> · /kasane quit");
			});
			return true;
		}
		if (["/fork", "/clone", "/import"].includes(action)) {
			this.warn("Kasane does not replace sessions. Use /kasane new or /resume");
			return true;
		}
		if (
			this.policy.owner !== tab &&
			(text.startsWith("!") || ["/export", "/share", "/debug", "/bug"].includes(action))
		) {
			this.warn("Read-only sessions cannot do this. Request write access in the session panel");
			return true;
		}
		return false;
	}

	private open(name = "", history?: SessionInfo, draft?: string) {
		if (history) {
			const existing = this.registry.tabs.get(history.id);
			if (existing) return this.activate(existing);
			if ([...this.pending.keys()].some((entry) => entry.id === history.id)) return;
		}
		const manager = history ? this.project.open(history) : this.project.create();
		const id = this.registry.identify(manager);
		const existing = this.registry.find(id);
		if (existing) return this.activate(existing);
		if ([...this.pending.keys()].some((p) => p.id === id.id || (p.file && p.file === id.file))) return;
		const opening = createChild(this.factory, this.agentDir, manager, history ? "resume" : "new")
			.then(
				async (runtime) => {
					await this.editorReleased;
					if (this.quitting) {
						return runtime.dispose();
					}
					this.dispatch(() => {
						const duplicate = this.registry.find(id);
						if (duplicate) {
							void runtime.dispose().catch((e) => this.warn(e));
							this.activate(duplicate);
							return;
						}
						try {
							if (name) runtime.session.setSessionName(clean(name));
							this.attach(
								runtime,
								id,
								{
									startupDiagnostics: [...runtime.diagnostics],
									modelFallbackMessage: runtime.modelFallbackMessage,
								},
								true,
								draft,
							);
						} catch (error) {
							void runtime.dispose().catch((e) => this.warn(e));
							throw error;
						}
					});
				},
				(error) => {
					if (!this.quitting) this.warn(error);
				},
			)
			.finally(() => this.pending.delete(id));
		this.pending.set(id, opening);
	}

	rows(): Row[] {
		return [...this.registry.tabs.values()].map((tab) => ({
			id: tab.id,
			title: tab.title,
			model: tab.session.model?.id ?? "—",
			writer: tab === this.policy.owner,
			active: tab === this.registry.active,
			status: tab.status,
		}));
	}

	private dismiss() {
		this.overlay?.handle.hide();
		this.overlay = undefined;
	}

	private panel(history?: SessionInfo[]) {
		this.dismiss();
		const active = this.registry.active;
		if (!active) throw new Error("No active session");
		const panel = new Panel({
			keys: this.keys,
			height: () => this.device.rows,
			history: !!history,
			rows: () =>
				history
					? history.map((info) => ({
							id: info.id,
							title: info.name || info.firstMessage || info.id.slice(-8),
							model: "",
							status: { ...initialStatus(), phase: "ready", activity: info.modified.toLocaleString() },
							active: active.id === info.id,
							writer: false,
						}))
					: this.rows(),
			dispatch: (action) => {
				this.dismiss();
				this.dispatch(() => this.act(action, history));
			},
		});
		this.overlay = { panel, handle: active.mode.showPanel(panel) };
		return panel;
	}

	private history() {
		const owner = this.registry.active;
		void this.project.history().then(
			(entries) =>
				this.dispatch(() => {
					if (this.registry.active === owner && !this.overlay) this.panel(entries);
				}),
			(error) => this.warn(error),
		);
	}

	private act(action: Action, history?: SessionInfo[]) {
		switch (action.kind) {
			case "dismiss":
				return;
			case "create":
				return this.open(action.value);
			case "history":
				return this.history();
			case "document": {
				const root = realpathSync.native(this.project.cwd);
				const path = realpathSync.native(resolve(root, action.value.replace(/^@/, "")));
				const ref = relative(root, path);
				if (isAbsolute(ref) || ref.startsWith(`..${sep}`) || !statSync(path).isFile())
					throw new Error("Choose a file inside the project");
				return this.open(
					"",
					undefined,
					`Read @${/\s/.test(ref) ? `"${ref}"` : ref} and verify the project against this document.`,
				);
			}
		}
		if (history) {
			const info = history.find((h) => h.id === action.id);
			if (info) this.open("", info);
			return;
		}
		const tab = this.registry.tabs.get(action.id);
		if (!tab) return;
		switch (action.kind) {
			case "activate":
				return this.activate(tab);
			case "rename":
				tab.session.setSessionName(action.value);
				return;
			case "writer":
				this.policy.transfer(tab);
				this.registry.active?.mode.refreshView();
				return;
			case "close":
				return this.requestClose(tab);
			case "abort":
				return this.confirm(`Abort this turn and clear the queue? ${tab.impact()}`, () => {
					if (this.registry.current(tab)) void bounded(tab.abort()).catch((e) => this.warn(e));
				});
		}
	}

	private confirm(message: string, accept: () => void) {
		this.panel().confirm(message, () => {
			this.dismiss();
			this.dispatch(accept);
		});
	}

	private requestClose(tab: Tab) {
		if (!this.registry.current(tab)) return;
		const last = this.registry.tabs.size === 1;
		if (last || tab.busy() || tab.mode.hasDraft) {
			this.confirm(
				`${last ? "Close the last session and quit Pi" : "Abort and close the session"}? ${tab.impact()}`,
				() => this.close(tab),
			);
		} else this.close(tab);
	}

	private close(tab: Tab) {
		if (!this.registry.current(tab)) return;
		const fallback = this.registry.previous(tab, (t) => t.status.phase !== "closing");
		if (!fallback && tab === this.registry.active) return void this.quit();
		if (tab === this.registry.active && fallback) this.activate(fallback);
		tab.status = { ...tab.status, phase: "closing" };
		void bounded(tab.dispose()).then(
			() =>
				this.dispatch(() => {
					this.policy.leave(tab);
					this.registry.remove(tab);
					this.registry.active?.mode.refreshView();
				}),
			(error) => this.warn(error),
		);
	}

	private confirmQuit() {
		const details = [...this.registry.tabs.values()]
			.filter((t) => t.busy() || t.mode.hasDraft)
			.map((t) => `${t.impact()} · ${label(t.status)}`);
		this.confirm(
			`Quit all ${this.registry.tabs.size} sessions? Unsent drafts are lost. ${details.join(" / ")}`,
			() => void this.quit(),
		);
	}

	async quit() {
		if (this.quitting) return;
		this.quitting = true;
		this.dismiss();
		try {
			await this.editorReleased;
			await bounded(Promise.all(this.pending.values()).then(() => {}));
			const active = this.registry.active;
			const tabs = [...this.registry.tabs.values()].filter((t) => t !== active);
			if (active) tabs.push(active);
			for (const tab of tabs) {
				await bounded(tab.dispose());
				this.registry.remove(tab);
				this.policy.leave(tab);
			}
			await this.device.drainInput();
			this.done.resolve();
		} catch (error) {
			this.quitting = false;
			this.warn(error);
		}
	}
}
