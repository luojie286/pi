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

it("retains selection during updates, clips wide text and preserves conflicting shortcuts", () => {
	initTheme("dark");
	expect(availableKeys(new KeybindingsManager({ "app.clear": "f6" }), [])).toEqual([]);
	expect(availableKeys(new KeybindingsManager(), ["f6"])).toEqual([]);
	expect(availableKeys(new KeybindingsManager({ "app.kasane.toggle": "f7" }), [])).toEqual(["f7"]);
	const rows = Array.from({ length: 5 }, (_, i) => ({
		id: String(i),
		// Wide characters exercise visibleWidth clipping in the panel.
		title: `中文会话 n${i}`,
		model: "test",
		writer: i === 0,
		active: i === 0,
		status: initialStatus(),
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
});
