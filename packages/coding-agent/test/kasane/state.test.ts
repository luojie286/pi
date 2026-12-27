import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { availableKeys } from "../../src/modes/interactive/kasane/host.ts";
import { type Action, Panel } from "../../src/modes/interactive/kasane/panel.ts";
import { type Identity, Project, Registry } from "../../src/modes/interactive/kasane/registry.ts";
import { initialStatus, label, reduceStatus, summary, type Update } from "../../src/modes/interactive/kasane/status.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";

it("P0-04: waits for settlement through retry, deduplicates and prioritizes abort", () => {
	let status = initialStatus();
	let time = 0;
	const send = (event: Update) => {
		status = reduceStatus(status, event, true, ++time);
	};
	send({ type: "ready" });
	send({ type: "agent_start" });
	send({ type: "agent_end", messages: [fauxAssistantMessage("failure", { stopReason: "error" })], willRetry: true });
	send({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: "retry" });
	expect(label(status)).toBe("retrying");
	expect(status.unread).toBe(false);
	send({ type: "ui_prompt_start" });
	expect(summary([status])).toBe("0 running · 1 waiting");
	send({ type: "ui_prompt_end" });
	send({ type: "auto_retry_end", success: true, attempt: 1 });
	send({ type: "agent_end", messages: [fauxAssistantMessage("success")], willRetry: false });
	send({ type: "agent_settled", aborted: false });
	expect(label(status)).toBe("new result");
	const settled = status;
	send({ type: "agent_settled", aborted: false });
	expect(status).toBe(settled);
	send({ type: "agent_start" });
	send({ type: "agent_settled", aborted: true });
	expect(label(status)).toBe("aborted");
});

it("displays the remaining lock waits after a parallel wait or turn ends", () => {
	expect(label({ ...initialStatus(), phase: "not_started" })).toBe("not started");
	expect(label(initialStatus())).toBe("starting");
	expect(label({ ...initialStatus(), phase: "not_started", unavailable: true })).toBe("unavailable");

	let status = initialStatus();
	let now = 0;
	const send = (event: Update) => {
		status = reduceStatus(status, event, false, ++now);
	};
	const a = Symbol();
	const b = Symbol();
	const shell = Symbol();
	send({ type: "ready" });
	send({ type: "agent_start" });
	send({ type: "lock_wait", id: a, state: { waiting: true, kind: "file", path: "/tmp/a.ts" } });
	send({ type: "lock_wait", id: b, state: { waiting: true, kind: "file", path: "/tmp/b.ts" } });
	expect(label(status)).toBe("file lock: /tmp/a.ts");
	expect(summary([status])).toBe("1 running · 0 waiting");
	send({ type: "lock_wait", id: a, state: { waiting: false } });
	expect(label(status)).toBe("file lock: /tmp/b.ts");
	send({ type: "lock_wait", id: b, state: { waiting: false } });
	expect(label(status)).toBe("running");

	// A direct shell can still be queued after a concurrently running agent turn settles.
	send({ type: "lock_wait", id: shell, state: { waiting: true, kind: "shell" } });
	send({ type: "agent_settled", aborted: false });
	expect(label(status)).toBe("shell lock");
	send({ type: "lock_wait", id: shell, state: { waiting: false } });
	expect(status.lockWaits).toBeUndefined();
	expect(label(status)).toBe("idle");
	// Not-started and unavailable entries do not inflate running/waiting totals.
	expect(summary([{ ...initialStatus(), phase: "not_started" }])).toBe("0 running · 0 waiting");
});

it("P0-07/10: isolates custom history, deduplicates by identity and rejects stale generations", async () => {
	const root = mkdtempSync(join(tmpdir(), "session project "));
	try {
		const dir = join(root, "missing", "history");
		const manager = SessionManager.create(root, dir);
		const registry = new Registry<Identity>();
		const first = registry.identify(manager);
		registry.tabs.set(first.id, first);
		manager.appendSessionInfo("history name");
		manager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage("saved result"));
		const other = SessionManager.create(tmpdir(), dir);
		other.appendMessage(fauxAssistantMessage("other"));
		const project = new Project(SessionManager.create(root, dir));
		const entries = await project.history();
		expect(entries).toHaveLength(1);
		const saved = project.open(entries[0]);
		expect(saved.getSessionName()).toBe("history name");
		expect(saved.buildSessionContext().messages).toHaveLength(2);
		const next = registry.identify(saved);
		expect(registry.find(next)).toBe(first);
		expect(registry.find({ ...next, id: "different" })).toBe(first);
		registry.remove(first);
		registry.tabs.set(next.id, next);
		expect(registry.current(first)).toBe(false);
		expect(() => project.open({ ...entries[0], path: other.getSessionFile()! })).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("retains selection during updates, clips wide text and emits only manager actions", () => {
	initTheme("dark");
	expect(availableKeys(new KeybindingsManager({ "app.clear": "f6" }), [])).toEqual([]);
	expect(availableKeys(new KeybindingsManager(), ["f6"])).toEqual([]);
	expect(availableKeys(new KeybindingsManager({ "app.kasane.toggle": "f7" }), [])).toEqual(["f7"]);
	const rows = Array.from({ length: 5 }, (_, i) => ({
		id: String(i),
		// Wide characters exercise visibleWidth clipping in the panel.
		title: `中文会话 n${i}`,
		model: "test",
		readOnly: i === 2,
		active: i === 0,
		status: i === 4 ? { ...initialStatus(), phase: "not_started" as const } : initialStatus(),
	}));
	const actions: Action[] = [];
	const panel = new Panel({
		keys: new KeybindingsManager(),
		height: () => 24,
		rows: () => rows,
		dispatch: (action) => actions.push(action),
	});
	panel.handleInput("/");
	panel.handleInput("n");
	panel.handleInput("3");
	panel.handleInput("\r");
	rows[3].status.waiting = true;
	const lines = panel.render(30);
	expect(lines.every((line) => visibleWidth(line) <= 30)).toBe(true);
	expect(lines.join("")).toContain("waiting");
	panel.handleInput("\r");
	expect(actions).toEqual([{ kind: "activate", id: "3" }]);

	// Removed features (N, H, F) no longer emit create/history/document actions.
	for (const removed of ["n", "h", "f", "d"]) {
		actions.length = 0;
		panel.handleInput(removed);
		expect(actions).toEqual([]);
	}
	// Manager keys: A add, W read-only, X interrupt, M/Delete remove.
	actions.length = 0;
	panel.handleInput("a");
	panel.handleInput("w");
	panel.handleInput("x");
	panel.handleInput("m");
	panel.handleInput("\x1b[3~");
	expect(actions).toEqual([
		{ kind: "add" },
		{ kind: "readOnly", id: "3" },
		{ kind: "abort", id: "3" },
		{ kind: "remove", id: "3" },
		{ kind: "remove", id: "3" },
	]);

	// R edits manager title in the input entry, supporting wide characters and cursor movement.
	actions.length = 0;
	panel.handleInput("r");
	panel.handleInput("中");
	expect(panel.render(40).every((line) => visibleWidth(line) <= 40)).toBe(true);
	panel.handleInput("\r");
	expect(actions).toEqual([{ kind: "rename", id: "3", value: "中中文会话 n3" }]);

	// Esc dismisses back to current session from list, search and confirmation states.
	actions.length = 0;
	panel.handleInput("\x1b");
	panel.handleInput("a");
	actions.length = 0;
	panel.handleInput("\x1b");
	expect(actions).toEqual([{ kind: "dismiss" }]);
});
