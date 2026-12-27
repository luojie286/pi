import type { AgentSessionEvent } from "../../../core/agent-session.ts";

type Result = "none" | "ok" | "aborted" | "error";
export interface Status {
	phase: "opening" | "ready" | "closing" | "faulted";
	runOpen: boolean;
	retrying: boolean;
	compacting: boolean;
	waiting: boolean;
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
		activity: "启动",
		updated: Date.now(),
	};
}

export type Update =
	| AgentSessionEvent
	| { type: "ui_prompt_start" | "ui_prompt_end" | "ready" }
	| { type: "failed" }
	| { type: "shell"; command?: string; result?: Result };

export function reduceStatus(state: Status, event: Update, background: boolean, now: number): Status {
	// Ignore token deltas: even allocating a new row on every chunk is unnecessary.
	switch (event.type) {
		case "ready":
			return { ...state, phase: "ready", activity: "已就绪", updated: now };
		case "agent_start":
			return {
				...state,
				runOpen: true,
				attempt: "none",
				lastResult: "none",
				unread: false,
				activity: "生成中",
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
			return { ...state, retrying: true, runOpen: true, activity: "等待重试", updated: now };
		case "auto_retry_end":
			return { ...state, retrying: false };
		case "compaction_start":
			return { ...state, compacting: true, updated: now };
		case "compaction_end":
			return { ...state, compacting: false, updated: now };
		case "ui_prompt_start":
			return { ...state, waiting: true, activity: "等待输入", updated: now };
		case "ui_prompt_end":
			return { ...state, waiting: false, updated: now };
		case "shell":
			return {
				...state,
				bash: event.command,
				lastResult: event.result ?? "none",
				activity: event.command ?? "Shell 结束",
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
				activity: lastResult === "ok" ? "已完成" : lastResult === "error" ? "失败" : "中止",
			};
		}
		default:
			return state;
	}
}

export function label(s: Status) {
	if (s.phase === "faulted") return "异常";
	if (s.phase === "closing") return "关闭中";
	if (s.waiting) return "待确认";
	if (s.phase === "opening") return "启动中";
	if (s.retrying) return "重试中";
	if (s.compacting) return "整理上下文";
	if (s.runOpen || s.bash) return "运行中";
	if (s.lastResult === "error") return "本轮失败";
	if (s.lastResult === "aborted") return "已中止";
	return s.unread ? "有新结果" : "空闲";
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
	return `${running} 运行 · ${waiting} 待确认${unread ? ` · ${unread} 未读` : ""}`;
}
