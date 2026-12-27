import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import { LockTable, MemoryLockBackend } from "../../src/modes/interactive/kasane/locks.ts";
import { readOnly } from "../../src/modes/interactive/kasane/write-policy.ts";
import { createHarness, getToolResult } from "../suite/harness.ts";

it("keeps manual read-only opt-in: survives reload, refuses tools/shell and restores cleanly", async () => {
	const h = await createHarness({
		initialActiveToolNames: ["read", "find", "write", "edit", "bash", "powershell", "ls", "grep"],
	});
	try {
		const file = join(h.tempDir, "sentinel.txt");
		writeFileSync(file, "unchanged");
		const session = h.session;
		// Default is unrestricted: no global writer exists anymore.
		expect(session.getActiveToolNames()).toContain("write");
		session.setToolFilter(readOnly);
		expect(session.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);
		expect(readOnly("read", false)).toBe(false);
		expect(readOnly("unknown", true)).toBe(false);
		session.setActiveToolsByName(["read", "write", "bash"]);
		await session.reload({ preserveApiProviders: true });
		expect(session.getCallableToolNames()).toEqual(["read"]);
		await expect(session.executeBash("echo blocked")).rejects.toThrow("read-only");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: file, content: "changed" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("attempt write");
		expect(getToolResult(h, "write").isError).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("unchanged");

		session.setToolFilter(undefined);
		expect(session.getActiveToolNames()).toContain("write");
	} finally {
		h.cleanup();
	}
});

it("locks write execution per canonical file across sessions without trimming write tools", async () => {
	const order: string[] = [];
	const startedFirst = Promise.withResolvers<void>();
	const gateFirst = Promise.withResolvers<void>();

	const makeWriteTool = (): AgentTool => ({
		name: "write",
		label: "write",
		description: "controlled write",
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
		async execute(_id, params) {
			const { content } = params as { path: string; content: string };
			order.push(content);
			if (content === "first") {
				startedFirst.resolve();
				await gateFirst.promise;
			}
			return { content: [{ type: "text", text: `wrote ${content}` }], details: {} };
		},
	});

	const a = await createHarness({
		provider: "lock-file-a",
		tools: [makeWriteTool()],
		initialActiveToolNames: ["write"],
	});
	const b = await createHarness({
		provider: "lock-file-b",
		tools: [makeWriteTool()],
		initialActiveToolNames: ["write"],
	});
	const c = await createHarness({
		provider: "lock-file-c",
		tools: [makeWriteTool()],
		initialActiveToolNames: ["write"],
	});
	const backend = new MemoryLockBackend();
	try {
		for (const h of [a, b, c]) h.session.setToolLocks(new LockTable({ cwd: a.tempDir, backend, timeoutMs: 3000 }));
		for (const h of [a, b, c]) expect(h.session.getActiveToolNames()).toEqual(["write"]);

		const waitsB: boolean[] = [];
		b.session.onToolLockWait = (state) => waitsB.push(state.waiting);
		const targetFile = join(a.tempDir, "target.txt");
		const otherFile = join(c.tempDir, "other.txt");

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: targetFile, content: "first" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("a done"),
		]);
		b.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: targetFile, content: "second" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("b done"),
		]);
		c.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: otherFile, content: "other" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("c done"),
		]);

		const pa = a.session.prompt("write first");
		await startedFirst.promise;
		const pb = b.session.prompt("write same file second");
		// Different canonical file is not blocked by the first file's lock.
		await c.session.prompt("write other file");
		expect(order).toEqual(["first", "other"]);
		expect(waitsB).toEqual([true]);

		gateFirst.resolve();
		await Promise.all([pa, pb]);
		expect(order).toEqual(["first", "other", "second"]);
		expect(waitsB).toEqual([true, false]);
		expect(getToolResult(a, "write").isError).toBe(false);
		expect(getToolResult(b, "write").isError).toBe(false);
		expect(backend.size).toBe(0);
	} finally {
		gateFirst.resolve();
		a.cleanup();
		b.cleanup();
		c.cleanup();
	}
});

it("locks shell execution across bash tool and direct executeBash, times out to model and aborts waits", async () => {
	const shellOrder: string[] = [];
	let runningShells = 0;
	let maxConcurrentShells = 0;
	const holdStarted = Promise.withResolvers<void>();
	const holdGate = Promise.withResolvers<void>();

	const makeBashTool = (): AgentTool => ({
		name: "bash",
		label: "bash",
		description: "controlled bash",
		parameters: Type.Object({ command: Type.String() }),
		async execute(_id, params) {
			const { command } = params as { command: string };
			runningShells++;
			maxConcurrentShells = Math.max(maxConcurrentShells, runningShells);
			try {
				shellOrder.push(`${command}:start`);
				if (command === "hold") {
					holdStarted.resolve();
					await holdGate.promise;
				}
				shellOrder.push(`${command}:end`);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			} finally {
				runningShells--;
			}
		},
	});

	const a = await createHarness({
		provider: "lock-shell-a",
		tools: [makeBashTool()],
		initialActiveToolNames: ["bash"],
	});
	const b = await createHarness({
		provider: "lock-shell-b",
		tools: [makeBashTool()],
		initialActiveToolNames: ["bash"],
	});
	const c = await createHarness({
		provider: "lock-shell-c",
		tools: [makeBashTool()],
		initialActiveToolNames: ["bash"],
	});
	const d = await createHarness({
		provider: "lock-shell-d",
		tools: [makeBashTool()],
		initialActiveToolNames: ["bash"],
	});
	const backend = new MemoryLockBackend();
	try {
		const projectCwd = a.tempDir;
		a.session.setToolLocks(new LockTable({ cwd: projectCwd, backend, timeoutMs: 2000 }));
		b.session.setToolLocks(new LockTable({ cwd: projectCwd, backend, timeoutMs: 60 }));
		c.session.setToolLocks(new LockTable({ cwd: projectCwd, backend, timeoutMs: 2000 }));
		d.session.setToolLocks(new LockTable({ cwd: projectCwd, backend, timeoutMs: 2000 }));

		a.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "hold" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("a shell done"),
		]);
		b.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "timeout-cmd" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("b handled timeout"),
		]);
		d.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "abort-cmd" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("d should not run this"),
		]);

		const pa = a.session.prompt("hold shell");
		await holdStarted.promise;

		// b times out waiting for the shell lock: error goes back to the model as an error tool result.
		await b.session.prompt("try shell");
		const timeoutResult = getToolResult(b, "bash");
		expect(timeoutResult.isError).toBe(true);
		const firstBlock = timeoutResult.content[0];
		expect(firstBlock?.type === "text" ? firstBlock.text : "").toMatch(/Timed out waiting for shell lock/);
		expect(shellOrder).not.toContain("timeout-cmd:start");

		// d queues on the shell lock and then aborts the turn while still queued.
		const dWaits: boolean[] = [];
		d.session.onToolLockWait = (state) => dWaits.push(state.waiting);
		const pd = d.session.prompt("abort while queued").catch(() => undefined);
		await vi.waitFor(() => expect(dWaits).toEqual([true]), { timeout: 2000 });
		d.session.abort();

		// Direct user shell (!) also waits on the same shell lock.
		let directRan = false;
		const ops: BashOperations = {
			exec: async () => {
				runningShells++;
				maxConcurrentShells = Math.max(maxConcurrentShells, runningShells);
				try {
					directRan = true;
					shellOrder.push("direct:start");
					shellOrder.push("direct:end");
					return { exitCode: 0 };
				} finally {
					runningShells--;
				}
			},
		};
		const directPromise = c.session.executeBash("echo direct", undefined, { operations: ops });
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
		expect(directRan).toBe(false);

		holdGate.resolve();
		await Promise.all([pa, pd, directPromise]);
		await d.session.waitForIdle();
		expect(d.session.isIdle).toBe(true);
		expect(shellOrder).not.toContain("abort-cmd:start");
		expect(shellOrder.indexOf("hold:end")).toBeLessThan(shellOrder.indexOf("direct:start"));
		expect(maxConcurrentShells).toBe(1);
		expect(backend.size).toBe(0);
	} finally {
		holdGate.resolve();
		a.cleanup();
		b.cleanup();
		c.cleanup();
		d.cleanup();
	}
});

it("blocks direct shell execution when the session becomes read-only during lock acquisition", async () => {
	const h = await createHarness({ initialActiveToolNames: ["read", "bash"] });
	const locks = new LockTable({ cwd: h.tempDir, backend: new MemoryLockBackend() });
	const acquired = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const holding = locks.withShellLock({}, async () => {
		acquired.resolve();
		await release.promise;
	});
	try {
		await acquired.promise;
		h.session.setToolLocks(locks);
		const waiting = vi.fn();
		h.session.onToolLockWait = waiting;
		const exec = vi.fn(async () => ({ exitCode: 0 }));
		const completion = expect(
			h.session.executeBash("echo queued", undefined, { operations: { exec } }),
		).rejects.toThrow("read-only");
		expect(waiting).toHaveBeenCalledWith({ waiting: true, kind: "shell" }, expect.any(Symbol));
		h.session.setToolFilter(readOnly);
		release.resolve();
		await completion;
		expect(exec).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		await holding;
		h.cleanup();
	}
});
