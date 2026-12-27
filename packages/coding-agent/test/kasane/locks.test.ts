import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
	DEFAULT_LOCK_TIMEOUT_MS,
	type LockAcquireOptions,
	type LockRelease,
	LockTable,
	MemoryLockBackend,
} from "../../src/modes/interactive/kasane/locks.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setup() {
	const root = mkdtempSync(join(tmpdir(), "kasane locks "));
	const otherRoot = mkdtempSync(join(tmpdir(), "kasane locks other "));
	return {
		root,
		otherRoot,
		cleanup: () => {
			rmSync(root, { recursive: true, force: true });
			rmSync(otherRoot, { recursive: true, force: true });
		},
	};
}

class RecordingBackend extends MemoryLockBackend {
	readonly keys: string[] = [];
	readonly timeouts: Array<number | undefined> = [];

	override acquire(key: string, options?: LockAcquireOptions): Promise<LockRelease> {
		this.keys.push(key);
		this.timeouts.push(options?.timeoutMs);
		return super.acquire(key, options);
	}
}

it("serializes same file across LockTables, runs different files in parallel and releases on error", async () => {
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const t1 = new LockTable({ cwd: s.root, backend });
		const t2 = new LockTable({ cwd: s.root, backend });
		const fileA = join(s.root, "a.txt");
		const fileB = join(s.root, "b.txt");
		const gate = Promise.withResolvers<void>();
		const startedA = Promise.withResolvers<void>();
		const startedB = Promise.withResolvers<void>();
		const order: string[] = [];

		const first = t1.withFileLock(fileA, {}, async () => {
			order.push("t1A");
			startedA.resolve();
			await gate.promise;
		});
		await startedA.promise;

		const secondA = t2.withFileLock(fileA, {}, async () => {
			order.push("t2A");
		});
		const secondB = t2.withFileLock(fileB, {}, async () => {
			order.push("t2B");
			startedB.resolve();
		});
		await startedB.promise;
		expect(order).toEqual(["t1A", "t2B"]);

		gate.resolve();
		await Promise.all([first, secondA, secondB]);
		expect(order).toEqual(["t1A", "t2B", "t2A"]);

		await expect(
			t1.withFileLock(fileA, {}, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await t2.withFileLock(fileA, { timeoutMs: 100 }, async () => "after-error")).toBe("after-error");
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("normalizes relative paths so equivalent paths share one lock", async () => {
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const t1 = new LockTable({ cwd: s.root, backend });
		const t2 = new LockTable({ cwd: s.root, backend });
		const gate = Promise.withResolvers<void>();
		const holder = t1.withFileLock("sub/../a.txt", {}, () => gate.promise);
		const contender = t2.withFileLock(resolve(s.root, "a.txt"), { timeoutMs: 30 }, async () => "ran");
		await expect(contender).rejects.toThrow(/Timed out waiting for file lock/);
		gate.resolve();
		await holder;
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("serves queued file locks in strict FIFO order without barging and balances onWait", async () => {
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const table = new LockTable({ cwd: s.root, backend });
		const file = join(s.root, "fifo.txt");
		const gate = Promise.withResolvers<void>();
		const order: number[] = [];
		const events: string[] = [];

		const holder = table.withFileLock(file, {}, async () => {
			order.push(0);
			await gate.promise;
		});
		const waiters: Promise<unknown>[] = [];
		for (let i = 1; i <= 4; i++) {
			waiters.push(
				table.withFileLock(
					file,
					{
						onWait: (state) => events.push(state.waiting ? `wait:${i}` : `clear:${i}`),
					},
					async () => {
						order.push(i);
					},
				),
			);
			// Yield microtasks between submissions so queueing happens at different ticks.
			await Promise.resolve();
		}
		expect(events).toEqual(["wait:1", "wait:2", "wait:3", "wait:4"]);
		gate.resolve();
		await Promise.all([holder, ...waiters]);
		expect(order).toEqual([0, 1, 2, 3, 4]);
		expect(events).toEqual(["wait:1", "wait:2", "wait:3", "wait:4", "clear:1", "clear:2", "clear:3", "clear:4"]);
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("times out queued waiters without disturbing the holder and defaults to 60s", async () => {
	expect(DEFAULT_LOCK_TIMEOUT_MS).toBe(60_000);
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const table = new LockTable({ cwd: s.root, backend });
		const file = join(s.root, "timeout.txt");
		const gate = Promise.withResolvers<void>();
		const holder = table.withFileLock(file, {}, () => gate.promise);
		const waits: boolean[] = [];
		let ran = false;
		const waiter = table.withFileLock(
			file,
			{
				timeoutMs: 40,
				onWait: (state) => waits.push(state.waiting),
			},
			async () => {
				ran = true;
			},
		);
		await expect(waiter).rejects.toThrow(/after 40ms/);
		expect(waits).toEqual([true, false]);
		expect(ran).toBe(false);

		// Holder still owns the lock after someone else timed out.
		await expect(table.withFileLock(file, { timeoutMs: 25 }, async () => "x")).rejects.toThrow(/Timed out/);
		gate.resolve();
		await holder;
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}

	// Default timeout is 60s even without per-call timeoutMs.
	vi.useFakeTimers();
	try {
		const defaultBackend = new MemoryLockBackend();
		const key = "file:default-timeout";
		const release = await defaultBackend.acquire(key, { label: "shell lock" });
		let failure: unknown;
		const pending = defaultBackend.acquire(key, { label: "shell lock" });
		pending.catch((error) => {
			failure = error;
		});
		await vi.advanceTimersByTimeAsync(59_999);
		expect(failure).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("after 60000ms");
		release();
		const nextRelease = await defaultBackend.acquire(key, { label: "shell lock" });
		nextRelease();
		expect(defaultBackend.size).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it("aborts queued waits and pre-aborted signals without leaking locks or queue entries", async () => {
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const table = new LockTable({ cwd: s.root, backend });
		const file = join(s.root, "abort.txt");
		const gate = Promise.withResolvers<void>();
		const holder = table.withFileLock(file, {}, () => gate.promise);

		const controller = new AbortController();
		const waits: boolean[] = [];
		let ran = false;
		const waiter = table.withFileLock(
			file,
			{ signal: controller.signal, onWait: (state) => waits.push(state.waiting) },
			async () => {
				ran = true;
			},
		);
		controller.abort();
		await expect(waiter).rejects.toThrow("Operation aborted");
		expect(waits).toEqual([true, false]);
		expect(ran).toBe(false);
		// Only the holder's entry remains in the map.
		expect(backend.size).toBe(1);

		const preAborted = new AbortController();
		preAborted.abort();
		await expect(
			table.withFileLock(join(s.root, "free.txt"), { signal: preAborted.signal }, async () => "never"),
		).rejects.toThrow("Operation aborted");
		expect(backend.size).toBe(1);

		gate.resolve();
		await holder;
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("sorts and deduplicates multi-file locks, cleans up partial acquisition and avoids deadlock", async () => {
	const s = setup();
	const backend = new RecordingBackend();
	try {
		const table = new LockTable({ cwd: s.root, backend });
		const fileA = join(s.root, "a.txt");
		const fileB = join(s.root, "b.txt");

		await table.withFileLocks([fileB, fileA, fileB], {}, async () => "done");
		expect(backend.keys).toHaveLength(2);
		expect(backend.keys).toEqual([...backend.keys].sort());
		expect(backend.timeouts[0]).toBe(DEFAULT_LOCK_TIMEOUT_MS);

		// Hold B in another session so withFileLocks acquires A and then times out on B.
		const t2 = new LockTable({ cwd: s.root, backend });
		const gateB = Promise.withResolvers<void>();
		const holderB = t2.withFileLock(fileB, {}, () => gateB.promise);
		const seenPaths: string[] = [];
		let ranMulti = false;
		await expect(
			table.withFileLocks(
				[fileB, fileA],
				{ timeoutMs: 50, onWait: (state) => state.waiting && state.kind === "file" && seenPaths.push(state.path) },
				async () => {
					ranMulti = true;
				},
			),
		).rejects.toThrow(/file lock/);
		expect(ranMulti).toBe(false);
		expect(seenPaths).toEqual([resolve(s.root, "b.txt")]);
		// A was acquired before B timed out and must have been released.
		expect(await t2.withFileLock(fileA, { timeoutMs: 50 }, async () => "A-free")).toBe("A-free");
		gateB.resolve();
		await holderB;

		// Contending callers submitting paths in opposite orders never deadlock.
		let active = 0;
		let maxActive = 0;
		await Promise.all(
			Array.from({ length: 16 }, (_, i) =>
				table.withFileLocks(i % 2 ? [fileB, fileA] : [fileA, fileB], { timeoutMs: 2_000 }, async () => {
					active++;
					maxActive = Math.max(maxActive, active);
					await sleep(3);
					active--;
				}),
			),
		);
		expect(maxActive).toBe(1);
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("scopes shell locks per project with FIFO, abort and timeout, independent of file locks", async () => {
	const s = setup();
	const backend = new MemoryLockBackend();
	try {
		const s1 = new LockTable({ cwd: s.root, backend });
		const s2 = new LockTable({ cwd: s.root, backend });
		const otherProject = new LockTable({ cwd: s.otherRoot, backend });
		const file = join(s.root, "independent.txt");

		const gate = Promise.withResolvers<void>();
		const holder = s1.withShellLock({}, () => gate.promise);
		const shellWaits: string[] = [];

		// Other projects' shell locks and same project's file locks do not block on shell lock.
		expect(await otherProject.withShellLock({ timeoutMs: 30 }, async () => "other-shell")).toBe("other-shell");
		expect(await s2.withFileLock(file, { timeoutMs: 30 }, async () => "file-ok")).toBe("file-ok");
		await expect(s2.withShellLock({ timeoutMs: 30 }, async () => "never")).rejects.toThrow(/shell lock/);

		const order: string[] = [];
		const w1 = s2.withShellLock({ onWait: (st) => shellWaits.push(st.waiting ? "wait1" : "clear1") }, async () => {
			order.push("w1");
		});
		const abort2 = new AbortController();
		const w2 = s2.withShellLock({ signal: abort2.signal }, async () => {
			order.push("w2");
		});
		const w3 = s1.withShellLock({}, async () => {
			order.push("w3");
		});
		abort2.abort();

		gate.resolve();
		await Promise.all([holder, w1, w3, w2.catch((error: unknown) => expect(error).toBeInstanceOf(Error))]);
		expect(order).toEqual(["w1", "w3"]);
		expect(shellWaits).toEqual(["wait1", "clear1"]);
		expect(backend.size).toBe(0);
	} finally {
		s.cleanup();
	}
});

it("shares the default process-wide backend across LockTable instances", async () => {
	const s = setup();
	try {
		const a = new LockTable({ cwd: s.root });
		const b = new LockTable({ cwd: s.root });
		const gate = Promise.withResolvers<void>();
		const holder = a.withShellLock({}, () => gate.promise);
		await expect(b.withShellLock({ timeoutMs: 20 }, async () => "no")).rejects.toThrow(/shell lock/);
		gate.resolve();
		await holder;
		expect(await b.withShellLock({ timeoutMs: 100 }, async () => "yes")).toBe("yes");
	} finally {
		s.cleanup();
	}
});
