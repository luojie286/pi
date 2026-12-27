// vitest: isolated (InteractiveMode owns global theme and keybindings)
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as measureWindow } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { KasaneHost } from "../../src/modes/interactive/kasane/host.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "../suite/harness.ts";
import { FakeTerminal } from "./fake-terminal.ts";

const toggle = "\x1b[17~";
const up = "\x1b[A";
const down = "\x1b[B";
const enter = "\r";
const paste = (value: string) => `\x1b[200~${value}\x1b[201~`;

async function startHost(storage: "memory" | "disk" = "memory") {
	const cwd = mkdtempSync(join(tmpdir(), "kasane project "));
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	initTheme("dark");
	const created: Harness[] = [];
	const factory: CreateAgentSessionRuntimeFactory = async ({ sessionManager }) => {
		const harness = await createHarness({
			sessionManager,
			provider: `host-${created.length}`,
			settings: { quietStartup: true, retry: { enabled: true, maxRetries: 2, baseDelayMs: 200 } },
		});
		created.push(harness);
		const { session, settingsManager } = harness;
		const services = {
			cwd,
			agentDir: cwd,
			modelRuntime: session.modelRuntime,
			settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		};
		return { session, services, extensionsResult: services.resourceLoader.getExtensions(), diagnostics: [] };
	};
	const first = await createAgentSessionRuntime(factory, {
		cwd,
		agentDir: cwd,
		sessionManager:
			storage === "memory" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, join(cwd, "session history")),
	});
	const device = new FakeTerminal();
	const host = new KasaneHost(first, factory, device);
	const send = (...keys: string[]) => {
		for (const key of keys) device.input?.(key);
	};
	const active = () => host.rows().find((row) => row.active);
	const ready = async (index: number) =>
		vi.waitFor(
			() => {
				expect(active()?.status.phase).toBe("ready");
				expect(active()?.id).toBe(created[index]?.session.sessionId);
			},
			{ timeout: 4000, interval: 10 },
		);
	const before = process.listenerCount("SIGTERM");
	const run = host.run({});
	run.catch(() => {});
	const cleanup = async () => {
		await host.quit();
		await run;
		for (const harness of created) harness.cleanup();
		rmSync(cwd, { recursive: true, force: true });
	};
	try {
		await Promise.race([
			ready(0),
			run.then(() => {
				throw Error("host stopped");
			}),
		]);
		return { created, host, send, ready, device, active, before, run, cleanup, cwd };
	} catch (error) {
		await cleanup();
		throw error;
	}
}

it("/resume opens the native picker and only deletes a closed session after confirmation", async () => {
	const { cwd, host, device, created, send, ready, cleanup } = await startHost("disk");
	try {
		const saved = SessionManager.create(cwd, created[0].sessionManager.getSessionDir());
		saved.appendSessionInfo("DeleteFixture");
		saved.appendMessage(fauxAssistantMessage("fixture"));
		const file = saved.getSessionFile()!;
		const openPicker = async () => {
			device.writes = [];
			send(paste("/resume"), enter);
			await vi.waitFor(() => expect(device.writes.join("")).toContain("DeleteFixture"));
			expect(device.writes.join("")).toContain("delete");
		};
		const confirmDelete = async () => {
			device.writes = [];
			send("\x04");
			await vi.waitFor(() => expect(device.writes.join("")).toContain("Delete session?"));
		};

		await openPicker();
		await confirmDelete();
		send("\x1b");
		expect(existsSync(file)).toBe(true);
		send(enter);
		await ready(1);
		expect(host.rows()).toHaveLength(2);

		// A background tab still owns this file. Renaming must update its live
		// session, and selecting it again must not start another runtime.
		send(toggle, up, enter);
		await ready(0);
		await openPicker();
		device.writes = [];
		send("\x04");
		await vi.waitFor(() => expect(device.writes.join("")).toContain("still open"));
		expect(existsSync(file)).toBe(true);
		send("\x12", "X", enter);
		await vi.waitFor(() => expect(created[1].session.sessionName).toContain("X"));
		await vi.waitFor(() => expect(device.writes.join("")).toContain("DeleteFixture"));
		send(enter);
		await ready(1);
		expect(created).toHaveLength(2);

		send(toggle, "d");
		await vi.waitFor(() => expect(host.rows()).toHaveLength(1));
		expect(existsSync(file)).toBe(true);
		await openPicker();
		await confirmDelete();
		send(enter);
		await vi.waitFor(() => expect(existsSync(file)).toBe(false));
		expect(host.rows()).toHaveLength(1);
		expect(created.every((h) => h.faux.state.callCount === 0)).toBe(true);
		send("\x1b");
	} finally {
		await cleanup();
	}
}, 15000);

it("restores native history once, previews references, and guards direct commands", async () => {
	const { cwd, created, send, host, active, ready, device, cleanup } = await startHost("disk");
	try {
		writeFileSync(join(cwd, "check list.md"), "confirmation only");
		send(toggle, "f", paste("check list.md"), enter);
		await ready(1);
		const second = created[1];
		expect(second.session.extensionRunner.getUIContext().getEditorText()).toContain('@"check list.md"');
		expect(second.faux.state.callCount).toBe(0);
		const shell = vi.spyOn(second.session, "executeBash");
		const editor = second.session.extensionRunner.getUIContext();
		for (const text of ["!echo blocked", "!!echo blocked", "/fork", "/clone", "/import missing.jsonl"]) {
			editor.setEditorText(text);
			send(enter);
		}
		expect(shell).not.toHaveBeenCalled();
		expect(host.rows()).toHaveLength(2);
		expect(second.faux.state.callCount).toBe(0);
		second.setResponses([fauxAssistantMessage("verification result")]);
		send(paste("verify"), enter);
		await vi.waitFor(() => expect(active()?.status.lastResult).toBe("ok"));
		second.session.setSessionName("history check");
		send(toggle, "d");
		await vi.waitFor(() => expect(host.rows()).toHaveLength(1));
		for (let i = 0; i < 2; i++) {
			device.writes = [];
			send(toggle, "h");
			await vi.waitFor(() => expect(device.writes.join("")).toContain("project history"));
			send(enter, enter);
			await ready(2);
			expect(active()?.title).toBe("history check");
			expect(active()?.status.runOpen).toBe(false);
			expect(created).toHaveLength(3);
			expect(created[2].faux.state.callCount).toBe(0);
			const messages = created[2].sessionManager.buildSessionContext().messages;
			expect(messages.filter((m) => m.role === "user" || m.role === "assistant").map(getMessageText)).toEqual([
				"verify",
				"verification result",
			]);
			send(toggle, up, enter);
			await ready(0);
		}
	} finally {
		await cleanup();
	}
}, 15000);

it("P0-04: waits through the provider retry, aborts a later attempt and keeps the session", async () => {
	const { created, send, ready, host, cleanup } = await startHost();
	try {
		send(toggle, "n", enter);
		await ready(1);
		const a = created[0];
		const transient = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		a.setResponses([transient(), fauxAssistantMessage("recovered"), transient()]);
		const first = a.session.prompt("retry");
		await vi.waitFor(() => expect(host.rows()[0].status.retrying).toBe(true), { interval: 5 });
		expect(host.rows()[0].status.unread).toBe(false);
		await first;
		expect(host.rows()[0].status).toMatchObject({ unread: true, lastResult: "ok", retrying: false });
		const next = a.session.prompt("abort");
		await vi.waitFor(() => expect(host.rows()[0].status.retrying).toBe(true), { interval: 5 });
		send(toggle, up, "x", "y");
		await next;
		expect(host.rows()[0].status.lastResult).toBe("aborted");
		expect(host.rows()).toHaveLength(2);
	} finally {
		await cleanup();
	}
}, 15000);

it("P0-02: restores the scrolled transcript and insertion point after a narrower resize", async () => {
	const { created, send, ready, device, cleanup } = await startHost();
	try {
		const a = created[0];
		a.setResponses([fauxAssistantMessage(Array.from({ length: 48 }, (_, i) => `ROW-${i}-END`).join("\n\n"))]);
		await a.session.prompt("long answer");
		await vi.waitFor(() => expect(device.writes.join("")).toContain("ROW-47-END"));
		device.writes = [];
		// Wide characters make the insertion point differ from its cell column.
		send(paste("草稿"), "\x1b[D", "\x1b[1;5H");
		await vi.waitFor(() => expect(device.writes.join("")).toContain("ROW-0-END"));
		send(toggle, "n", enter);
		await ready(1);
		device.columns = 58;
		device.resize?.();
		device.writes = [];
		send(toggle, up, enter);
		await ready(0);
		expect(device.writes.join("")).toContain("ROW-0-END");
		expect(device.writes.join("")).not.toContain("ROW-47-END");
		// The insertion point must come back as a character index, not a column.
		send("中");
		expect(a.session.extensionRunner.getUIContext().getEditorText()).toBe("草中稿");
	} finally {
		await cleanup();
	}
}, 15000);

it("runs independent full-screen views with a single input owner and cancels dialogs safely", async () => {
	const { created, host, send, ready, device, active, before, run, cleanup } = await startHost();
	const barrier = Promise.withResolvers<void>();
	try {
		const a = created[0];
		a.setResponses([
			async () => {
				await barrier.promise;
				return fauxAssistantMessage("result-A");
			},
		]);
		send(paste("first"), enter);
		await vi.waitFor(() => expect(active()?.status.runOpen).toBe(true));
		send(paste("unsent draft"), toggle, "n", paste("check B"), enter);
		await ready(1);
		const b = created[1];
		expect(b.session.sessionName).toBe("check B");
		expect(b.faux.state.callCount).toBe(0);
		expect(b.session.getActiveToolNames()).not.toContain("write");
		b.setResponses([fauxAssistantMessage("result-B")]);
		send(paste("second\nline"), enter);
		await vi.waitFor(() => expect(getAssistantTexts(b)).toEqual(["result-B"]));
		expect(b.faux.state.callCount).toEqual(1);
		expect(getAssistantTexts(a)).toEqual([]);
		const ui = a.session.extensionRunner.getUIContext();
		const confirmation = ui.confirm("confirm-A", "allow?");
		expect(host.rows()[0].status.waiting).toBe(true);
		device.columns = 64;
		device.resize?.();
		send(toggle, up, enter);
		await ready(0);
		send("\x1b");
		expect(await confirmation).toBe(false);
		expect(ui.getEditorText()).toBe("unsent draft");
		send(toggle, down, enter);
		await ready(1);
		device.writes = [];
		barrier.resolve();
		await vi.waitFor(() => expect(host.rows()[0].status.unread).toBe(true));
		expect(getAssistantTexts(a)).toEqual(["result-A"]);
		expect(device.writes.join("")).not.toContain("result-A");
		expect(process.listenerCount("SIGTERM")).toBe(before + 1);
		send(toggle, "w");
		await vi.waitFor(() => expect(active()?.writer).toBe(true));
		expect(a.session.getActiveToolNames()).not.toContain("write");
		expect(b.session.getActiveToolNames()).toContain("write");
		send("\x04");
		await ready(0);
		await vi.waitFor(() => expect(host.rows()).toHaveLength(1));
		expect(active()?.writer).toBe(false);
		expect(device.starts).toBe(1);
		send(toggle, "\x1b");
		ui.setEditorText("/kasane quit");
		send(enter);
		await new Promise<void>((resolve) => setImmediate(resolve));
		send("y");
		await run;
	} finally {
		barrier.resolve();
		await cleanup();
	}
	expect(device.stops).toBe(1);
	expect(process.listenerCount("SIGTERM")).toBe(before);
}, 15000);

it("P0-05/06: rolls back a failed first frame and closes a busy child without stopping A", async () => {
	const { created, send, device, host, ready, cleanup } = await startHost();
	const release = Promise.withResolvers<void>();
	try {
		const first = created[0];
		first.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage("A survived");
			},
		]);
		send(paste("keep working"), enter);
		await vi.waitFor(() => expect(host.rows()[0].status.runOpen).toBe(true));
		const original = device.write.bind(device);
		let failed = false;
		vi.spyOn(device, "write").mockImplementation((data) => {
			if (!failed && data.includes("\x1b[?1049h")) {
				failed = true;
				throw Error("injected mount failure");
			}
			original(data);
		});
		send(toggle, "n", enter);
		await vi.waitFor(() => {
			expect(failed).toBe(true);
			expect(host.rows()).toHaveLength(1);
		});
		await ready(0);
		send(toggle, "n", enter);
		await ready(2);
		const b = created[2];
		b.setResponses([
			async (_, options) => {
				if (!options?.signal?.aborted)
					await new Promise<void>((resolve) =>
						options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
					);
				return fauxAssistantMessage("aborted", { stopReason: "aborted" });
			},
		]);
		send(paste("do work"), enter);
		await vi.waitFor(() => expect(b.faux.state.callCount).toBe(1));
		send(toggle, "d", "y");
		await ready(0);
		await vi.waitFor(() => expect(host.rows()).toHaveLength(1));
		expect(first.session.isIdle).toBe(false);
		release.resolve();
		await vi.waitFor(() => expect(getAssistantTexts(first)).toEqual(["A survived"]));
	} finally {
		release.resolve();
		await cleanup();
	}
}, 15000);

it("P0-12: uses one terminal across 100 handoffs and 20 create-close cycles", async () => {
	const { created, host, send, ready, device, before, cleanup } = await startHost();
	const listeners = () =>
		["SIGTERM", "SIGHUP", "exit", "uncaughtException"].map((event) => process.listenerCount(event));
	const baseline = listeners();
	const intervals = vi.spyOn(globalThis, "setInterval");
	const cleared = vi.spyOn(globalThis, "clearInterval");
	async function idle() {
		const cpu = process.cpuUsage();
		const start = performance.now();
		await measureWindow(500);
		const usage = process.cpuUsage(cpu);
		return {
			rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
			cpuPercent: (usage.user + usage.system) / (10 * (performance.now() - start)),
			listeners: listeners(),
		};
	}
	try {
		const single = await idle();
		for (let i = 1; i <= 4; i++) {
			send(toggle, "n", enter);
			await ready(i);
		}
		const five = await idle();
		const durations: number[] = [];
		for (let i = 0; i < 110; i++) {
			device.writes = [];
			send(toggle, down);
			const start = performance.now();
			send(enter);
			if (i >= 10) durations.push(performance.now() - start);
			expect(device.writes.join("")).toContain("\x1b[?1049h");
			expect(listeners()).toEqual(baseline);
		}
		console.log("Kasane measurements", { single, five, p95Ms: durations.sort((a, b) => a - b)[94] });
		for (let count = 4; count > 0; count--) {
			send(toggle, "d");
			await vi.waitFor(() => expect(host.rows()).toHaveLength(count), { interval: 10 });
		}
		await ready(0);
		for (let i = 5; i <= 20; i++) {
			send(toggle, "n", enter);
			await ready(i);
			send(toggle, "d");
			await vi.waitFor(() => expect(host.rows()).toHaveLength(1), { interval: 10 });
		}
		expect(created.every((h) => h.faux.state.callCount === 0)).toBe(true);
		const stopped = new Set(cleared.mock.calls.map(([timer]) => timer));
		for (const timer of intervals.mock.results) {
			if (timer.type === "return") expect(stopped.has(timer.value)).toBe(true);
		}
		expect(listeners()).toEqual(baseline);
		expect(device.starts).toBe(1);
	} finally {
		await cleanup();
	}
	expect(process.listenerCount("SIGTERM")).toBe(before);
}, 30000);
