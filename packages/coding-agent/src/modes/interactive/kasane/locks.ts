import { resolveToCwd } from "../../../core/tools/path-utils.ts";
import { canonical } from "./registry.ts";

export const DEFAULT_LOCK_TIMEOUT_MS = 60_000;

export type LockRelease = () => void | Promise<void>;

export interface LockAcquireOptions {
	signal?: AbortSignal;
	/** Max wait time in ms. Defaults to DEFAULT_LOCK_TIMEOUT_MS. */
	timeoutMs?: number;
	/** Human-readable target used in timeout messages. */
	label?: string;
	/** Called synchronously once if the request is queued instead of granted immediately. */
	onWaitStart?: () => void;
}

/** Seam for a future cross-process .lock file backend. */
export interface LockBackend {
	acquire(key: string, options?: LockAcquireOptions): Promise<LockRelease>;
}

export type LockWaitState =
	| { waiting: false }
	| { waiting: true; kind: "file"; path: string }
	| { waiting: true; kind: "shell" };

export interface LockWaitOptions {
	/** Aborts lock waiting only. Once acquired, fn() owns cancellation via its own signal handling. */
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Each queued request has a matching start and end notification with the same id. */
	onWait?: (state: LockWaitState, id: symbol) => void;
}

export interface LockTableOptions {
	/** Project root: resolves relative tool paths and namespaces the shell lock. */
	cwd: string;
	/** Defaults to the process-wide sharedLockBackend so separate sessions share locks. */
	backend?: LockBackend;
	/** Default wait timeout in ms (DEFAULT_LOCK_TIMEOUT_MS). */
	timeoutMs?: number;
}

interface LockWaiter {
	grant: () => void;
}

interface LockQueue {
	held: boolean;
	waiters: LockWaiter[];
}

interface LockTarget {
	key: string;
	display: string;
}

export class MemoryLockBackend implements LockBackend {
	private readonly locks = new Map<string, LockQueue>();

	/** Keys currently held or queued. Useful for leak assertions. */
	get size(): number {
		return this.locks.size;
	}

	acquire(key: string, options: LockAcquireOptions = {}): Promise<LockRelease> {
		const { signal, onWaitStart } = options;
		if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
		const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
		const label = options.label ?? "lock";

		let existing = this.locks.get(key);
		if (!existing) {
			existing = { held: false, waiters: [] };
			this.locks.set(key, existing);
		}
		const queue: LockQueue = existing;
		if (!queue.held) {
			return Promise.resolve(this.hold(key, queue));
		}
		if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
			return Promise.reject(new Error(`Timed out waiting for ${label} after ${Math.max(0, timeoutMs)}ms`));
		}

		const deferred = Promise.withResolvers<LockRelease>();
		let timer: NodeJS.Timeout | undefined;
		let settled = false;

		function cleanup() {
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
		function cancel(error: Error) {
			if (settled) return;
			settled = true;
			cleanup();
			const index = queue.waiters.indexOf(waiter);
			if (index !== -1) queue.waiters.splice(index, 1);
			deferred.reject(error);
		}
		function onAbort() {
			cancel(new Error("Operation aborted"));
		}

		const waiter: LockWaiter = {
			grant: () => {
				if (settled) return;
				settled = true;
				cleanup();
				deferred.resolve(this.hold(key, queue));
			},
		};

		queue.waiters.push(waiter);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (Number.isFinite(timeoutMs)) {
			timer = setTimeout(() => {
				cancel(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
			}, timeoutMs);
		}
		onWaitStart?.();
		return deferred.promise;
	}

	private hold(key: string, queue: LockQueue): LockRelease {
		queue.held = true;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			// Hand off directly without marking free: prevents new callers from barging ahead of the FIFO queue.
			const next = queue.waiters.shift();
			if (!next) {
				queue.held = false;
				if (this.locks.get(key) === queue) this.locks.delete(key);
				return;
			}
			next.grant();
		};
	}
}

/** Process-wide default lock table. */
export const sharedLockBackend: LockBackend = new MemoryLockBackend();

/**
 * High-level locks for one project. Never hold a shell lock while acquiring file locks or vice versa;
 * built-in tools only ever take one kind (write/edit -> file lock, bash/powershell -> shell lock).
 */
export class LockTable {
	readonly cwd: string;
	private readonly shellKey: string;
	private readonly backend: LockBackend;
	private readonly timeoutMs: number;

	constructor(options: LockTableOptions) {
		this.cwd = options.cwd;
		this.shellKey = `shell:${canonical(options.cwd)}`;
		this.backend = options.backend ?? sharedLockBackend;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	}

	fileKey(path: string): string {
		return canonical(resolveToCwd(path, this.cwd));
	}

	withFileLock<T>(path: string, options: LockWaitOptions, fn: () => T | Promise<T>): Promise<T> {
		return this.withFileLocks([path], options, fn);
	}

	/** Deduplicates and sorts by normalized lock key to avoid AB-BA deadlocks. */
	withFileLocks<T>(paths: readonly string[], options: LockWaitOptions, fn: () => T | Promise<T>): Promise<T> {
		const byKey = new Map<string, LockTarget>();
		for (const path of paths) {
			const key = this.fileKey(path);
			if (!byKey.has(key)) byKey.set(key, { key: `file:${key}`, display: resolveToCwd(path, this.cwd) });
		}
		const sorted = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		return this.runExclusive(sorted, "file", options, fn);
	}

	withShellLock<T>(options: LockWaitOptions, fn: () => T | Promise<T>): Promise<T> {
		return this.runExclusive([{ key: this.shellKey, display: "" }], "shell", options, fn);
	}

	private async runExclusive<T>(
		targets: LockTarget[],
		kind: "file" | "shell",
		options: LockWaitOptions,
		fn: () => T | Promise<T>,
	): Promise<T> {
		const timeoutMs = options.timeoutMs ?? this.timeoutMs;
		const deadline = Date.now() + timeoutMs;
		const releases: LockRelease[] = [];
		let released = false;
		const releaseAll = async (): Promise<unknown> => {
			if (released) return undefined;
			released = true;
			const results = await Promise.allSettled(
				[...releases].reverse().map((release) => Promise.resolve().then(release)),
			);
			const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
			return failed ? failed.reason : undefined;
		};
		try {
			for (const target of targets) {
				const remaining = Number.isFinite(timeoutMs) ? Math.max(0, deadline - Date.now()) : timeoutMs;
				let waitId: symbol | undefined;
				try {
					const release = await this.backend.acquire(target.key, {
						signal: options.signal,
						timeoutMs: remaining,
						label: kind === "file" ? `file lock ${target.display}` : "shell lock",
						onWaitStart: () => {
							if (!options.onWait) return;
							waitId = Symbol();
							options.onWait?.(
								kind === "file"
									? { waiting: true, kind: "file", path: target.display }
									: { waiting: true, kind: "shell" },
								waitId,
							);
						},
					});
					releases.push(release);
				} finally {
					if (waitId) options.onWait?.({ waiting: false }, waitId);
				}
			}
			if (options.signal?.aborted) throw new Error("Operation aborted");
			const result = await fn();
			const releaseError = await releaseAll();
			if (releaseError !== undefined) throw releaseError;
			return result;
		} catch (error) {
			// Releases never mask the original failure and never run twice.
			await releaseAll();
			throw error;
		}
	}
}
