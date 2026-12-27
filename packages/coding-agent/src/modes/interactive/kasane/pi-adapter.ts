import type { Component, KeyId } from "@earendil-works/pi-tui";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../../core/agent-session-runtime.ts";
import type { SessionInfo, SessionManager } from "../../../core/session-manager.ts";
import { InteractiveMode, type InteractiveModeOptions } from "../interactive-mode.ts";
import type { Identity } from "./registry.ts";
import { initialStatus, label, type Update } from "./status.ts";
import type { TerminalView } from "./terminal-gate.ts";

export interface ManagedView {
	child: boolean;
	footer: Component;
	command(text: string): boolean;
	beginSessionSelection(): void;
	resume(info: SessionInfo): void;
	forkEntry(entryId: string, selectedText: string): void;
	deleteBlockReason(path: string): string | undefined;
	renameOpenSession(path: string, name: string): boolean;
	close(fromSignal: boolean): void;
	restore(): void;
	shortcuts(keys: KeyId[]): void;
	update(event: Update): void;
	edit<T>(run: () => Promise<T>): Promise<T>;
	shellResult(result: "aborted" | "error" | "ok"): void;
	finishShell(): void;
}

export async function createChild(
	factory: CreateAgentSessionRuntimeFactory,
	agentDir: string,
	manager: SessionManager,
	reason: "new" | "resume" | "fork",
	previousSessionFile?: string,
) {
	const runtime = await createAgentSessionRuntime(factory, {
		agentDir,
		cwd: manager.getCwd(),
		sessionManager: manager,
		sessionStartEvent: {
			type: "session_start",
			reason,
			...(previousSessionFile !== undefined ? { previousSessionFile } : {}),
		},
	});
	const failure = runtime.diagnostics.find((d) => d.type === "error");
	if (failure) {
		await runtime.dispose();
		throw new Error(failure.message);
	}
	return runtime;
}

export class Tab implements Identity {
	readonly id: string;
	readonly generation: number;
	readonly file?: string;
	readonly terminal: TerminalView;
	readonly runtime: AgentSessionRuntime;
	readonly mode: InteractiveMode;
	readonly unsubscribe: () => void;
	status = initialStatus();
	toggleKeys: KeyId[] = [];
	/** Manager-only title; never written to session_info. Undefined for temporary sessions. */
	managerTitle?: string;
	private loop?: Promise<void>;
	private disposing?: Promise<void>;
	private shell?: PromiseWithResolvers<void>;
	private readonly tools = new Map<string, string>();

	constructor(
		identity: Identity,
		runtime: AgentSessionRuntime,
		terminal: TerminalView,
		options: InteractiveModeOptions,
		hooks: Omit<ManagedView, "shellResult" | "finishShell">,
	) {
		this.id = identity.id;
		this.generation = identity.generation;
		this.file = identity.file;
		this.terminal = terminal;
		this.runtime = runtime;
		let result: "aborted" | "error" | "ok" = "error";
		const managed: ManagedView = {
			...hooks,
			update: (event) => {
				if (event.type === "shell" && event.command) {
					result = "error";
					this.shell = Promise.withResolvers<void>();
				}
				hooks.update(event);
			},
			shellResult: (value) => {
				result = value;
			},
			finishShell: () => {
				this.shell?.resolve();
				this.shell = undefined;
				hooks.update({ type: "shell", result });
			},
		};
		this.mode = new InteractiveMode(runtime, { ...options, terminal, managed, tuiMode: "fullscreen" });
		this.unsubscribe = this.session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				// Tool inputs come from the model. Only display an actual command
				// string, never an arbitrary JSON payload or tool output.
				const args: unknown = event.args;
				let description = event.toolName;
				if (
					(event.toolName === "bash" || event.toolName === "powershell") &&
					args &&
					typeof args === "object" &&
					"command" in args &&
					typeof args.command === "string"
				) {
					description += ` ${args.command}`;
				}
				this.tools.set(event.toolCallId, description);
			} else if (event.type === "tool_execution_end") this.tools.delete(event.toolCallId);
			hooks.update(event);
		});
		this.session.onToolLockWait = (state, id) => hooks.update({ type: "lock_wait", state, id });
	}

	get session() {
		return this.runtime.session;
	}
	get title() {
		// UUIDv7 prefixes repeat across sessions created close together.
		return this.managerTitle ?? (this.session.sessionName || this.id.slice(-8));
	}
	busy() {
		return (
			this.status.phase !== "ready" ||
			this.status.runOpen ||
			this.status.waiting ||
			this.tools.size > 0 ||
			!!this.shell ||
			!this.session.isIdle ||
			this.session.isBashRunning ||
			this.mode.pendingCount > 0
		);
	}
	impact() {
		const details = [this.title];
		if (this.mode.pendingCount > 0) details.push(`queue ${this.mode.pendingCount}`);
		if (this.mode.hasDraft) details.push("unsent draft");
		if (this.status.lockWaits?.size) details.push(label(this.status));
		if (this.mode.hasDraft) details.push("unsent draft");
		if (this.status.bash) details.push(`shell ${this.status.bash}`);
		details.push(...this.tools.values());
		return details.join(" · ");
	}
	mount(failed: (error: unknown) => void) {
		if (this.loop) {
			this.mode.resumeView();
			return;
		}
		// Mount through the first frame before returning to the gate. Never wait
		// for session_start here: it may require a dialog in this very view.
		this.loop = this.mode.startManagedView().catch(failed);
	}

	async abort(closing = false) {
		this.mode.cancelManagedInput(closing);
		this.session.abortBash();
		await Promise.all([this.session.abort(), this.shell?.promise]);
		if (this.session.isBashRunning) throw new Error("Shell is still running, try again later");
	}

	/** Native Esc semantics: restore queued input to this view's editor, abort the turn, keep the session. */
	async interrupt() {
		this.mode.interruptManaged();
		this.session.abortBash();
		await this.session.abort();
	}

	async dispose() {
		if (this.disposing) return this.disposing;
		await this.abort(true);
		if (!this.disposing) {
			// Do not cache failures forever: a failed teardown can be retried explicitly by the user.
			this.disposing = this.finish().catch((error: unknown) => {
				this.disposing = undefined;
				throw error;
			});
		}
		return this.disposing;
	}

	private async finish() {
		await this.loop;
		this.unsubscribe();
		this.session.extensionRunner.onPromptState = undefined;
		this.session.onToolLockWait = undefined;
		this.mode.stop("resume-hint");
		await this.runtime.dispose();
	}
}
