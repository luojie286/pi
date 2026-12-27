import type { AgentSessionEvent } from "../../../core/agent-session.ts";
import type { LockWaitState } from "./locks.ts";

type Result = "none" | "ok" | "aborted" | "error";

export interface Status {
	phase: "not_started" | "opening" | "ready" | "closing" | "faulted";
	runOpen: boolean;
	retrying: boolean;
	compacting: boolean;
	waiting: boolean;
	lockWaits?: ReadonlyMap<symbol, Extract<LockWaitState, { waiting: true }>>;
	unavailable?: boolean;
	bash?: string;
	unread: boolean;
	attempt: Result;
	lastResult: Result;
	activity: string;
	updated: number;
}

export function initialStatus(): Status {
	return {
		phase: "opening",
		runOpen: false,
		retrying: false,
		compacting: false,
		waiting: false,
		unread: false,
		attempt: "none",
		lastResult: "none",
		activity: "starting",
		updated: Date.now(),
	};
}

export type Update =
	| AgentSessionEvent
	| { type: "ui_prompt_start" | "ui_prompt_end" | "ready" }
	| { type: "failed" }
	| { type: "lock_wait"; state: LockWaitState; id: symbol }
	| { type: "shell"; command?: string; result?: Result };

export function reduceStatus(state: Status, event: Update, background: boolean, now: number): Status {
	// Ignore token deltas: even allocating a new row on every chunk is unnecessary.
	switch (event.type) {
		case "ready":
			return { ...state, phase: "ready", activity: "ready", updated: now };
		case "lock_wait": {
			const lockWaits = new Map(state.lockWaits);
			if (event.state.waiting) lockWaits.set(event.id, event.state);
			else lockWaits.delete(event.id);
			return { ...state, lockWaits: lockWaits.size ? lockWaits : undefined, updated: now };
		}
		case "agent_start":
			return {
				...state,
				runOpen: true,
				attempt: "none",
				lastResult: "none",
				unread: false,
				activity: "generating",
				updated: now,
			};
		case "tool_execution_start":
			return { ...state, activity: event.toolName, updated: now };
		case "agent_end": {
			const response = event.messages.findLast((m) => m.role === "assistant");
			const reason = response?.stopReason;
			return { ...state, attempt: reason === "aborted" ? "aborted" : reason === "error" ? "error" : "ok" };
		}
		case "auto_retry_start":
			return { ...state, retrying: true, runOpen: true, activity: "waiting to retry", updated: now };
		case "auto_retry_end":
			return { ...state, retrying: false };
		case "compaction_start":
			return { ...state, compacting: true, updated: now };
		case "compaction_end":
			return { ...state, compacting: false, updated: now };
		case "ui_prompt_start":
			return { ...state, waiting: true, activity: "waiting for input", updated: now };
		case "ui_prompt_end":
			return { ...state, waiting: false, updated: now };
		case "shell":
			return {
				...state,
				bash: event.command,
				lastResult: event.result ?? "none",
				activity: event.command ?? "shell finished",
				updated: now,
				unread: event.command ? false : background,
			};
		case "failed":
		case "agent_settled": {
			if (event.type === "agent_settled" && !state.runOpen) return state;
			const lastResult =
				event.type === "failed"
					? "error"
					: event.aborted
						? "aborted"
						: state.attempt === "none"
							? "ok"
							: state.attempt;
			return {
				...state,
				runOpen: false,
				retrying: false,
				lastResult,
				unread: background,
				updated: now,
				activity: lastResult === "ok" ? "done" : lastResult === "error" ? "failed" : "aborted",
			};
		}
		default:
			return state;
	}
}

export function label(s: Status) {
	if (s.unavailable) return "unavailable";
	if (s.phase === "faulted") return "faulted";
	if (s.phase === "closing") return "closing";
	if (s.phase === "not_started") return "not started";
	const lock = s.lockWaits?.values().next().value;
	if (lock?.kind === "file") return `file lock: ${lock.path}`;
	if (lock?.kind === "shell") return "shell lock";
	if (s.waiting) return "waiting";
	if (s.phase === "opening") return "starting";
	if (s.retrying) return "retrying";
	if (s.compacting) return "compacting";
	if (s.runOpen || s.bash) return "running";
	if (s.lastResult === "error") return "failed";
	if (s.lastResult === "aborted") return "aborted";
	return s.unread ? "new result" : "idle";
}

export function summary(states: Status[]) {
	let running = 0,
		waiting = 0,
		unread = 0;
	for (const s of states) {
		if (s.waiting) waiting++;
		else if (s.runOpen || s.bash || s.compacting || s.retrying) running++;
		if (s.unread) unread++;
	}
	return `${running} running · ${waiting} waiting${unread ? ` · ${unread} unread` : ""}`;
}
