import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir } from "../../../config.ts";
import { type FileEntry, SessionManager } from "../../../core/session-manager.ts";
import { getPathComparisonKey } from "../../../utils/paths.ts";
import { canonical } from "./registry.ts";

export type SessionAvailability = { available: true } | { available: false; unavailableReason: string };

export interface ManifestEntry {
	/** Canonical session JSONL path. Doubles as the manifest entry key. */
	sessionFile: string;
	sessionId: string;
	/** Manager-only title. Never written to session_info or sessionName. */
	title: string;
	addedAt: number;
	/** Reserved for per-entry cwd and future worktree support. */
	cwd?: string;
	/** Reserved for future worktree support. */
	worktree?: string;
	/** Computed from disk on load; never persisted. */
	available: boolean;
	/** Human-readable reason when available is false; never persisted. */
	unavailableReason?: string;
}

export interface AddManifestEntryOptions {
	sessionFile: string;
	title: string;
	/** Checked against the session file header when provided. */
	sessionId?: string;
	cwd?: string;
	worktree?: string;
}

export interface ManifestStoreOptions {
	/** Defaults to getAgentDir(). Pass explicitly in tests to avoid global env changes. */
	agentDir?: string;
}

interface StoredEntry {
	sessionFile: string;
	sessionId: string;
	title: string;
	addedAt: number;
	cwd?: string;
	worktree?: string;
}

interface ManifestSnapshot {
	items: ManifestEntry[];
	invalidEntries: unknown[];
}

export function manifestProjectKey(root: string): string {
	return createHash("sha256").update(canonical(root)).digest("hex").slice(0, 16);
}

/** Resolve symlinks of the nearest existing ancestor without losing path casing (canonical() lowercases on Windows). */
function normalizeFilePath(path: string): string {
	const absolute = resolve(path);
	let parent = absolute;
	const missing: string[] = [];
	while (!existsSync(parent) && dirname(parent) !== parent) {
		missing.unshift(basename(parent));
		parent = dirname(parent);
	}
	return join(realpathSync.native(parent), ...missing);
}

function sameFile(left: string, right: string): boolean {
	return canonical(left) === canonical(right);
}

/** Availability of a manifest entry's backing file (missing file, bad header, or id mismatch). */
export function checkSessionAvailability(sessionFile: string, sessionId: string): SessionAvailability {
	if (!existsSync(sessionFile)) {
		return { available: false, unavailableReason: "Session file not found" };
	}
	const header = SessionManager.peekHeader(sessionFile);
	if (!header) {
		return { available: false, unavailableReason: "Session file has no valid header" };
	}
	if (header.id !== sessionId) {
		return { available: false, unavailableReason: `Session id mismatch (found ${header.id})` };
	}
	return { available: true };
}

function cleanTitle(title: string): string {
	return title.replace(/[\r\n]+/g, " ").trim();
}

function toStoredEntry(entry: ManifestEntry): StoredEntry {
	return {
		sessionFile: entry.sessionFile,
		sessionId: entry.sessionId,
		title: entry.title,
		addedAt: entry.addedAt,
		...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
		...(entry.worktree !== undefined ? { worktree: entry.worktree } : {}),
	};
}

/** Same rule SessionManager._hasConversation() uses to create a file on disk. */
async function hasConversation(file: string): Promise<boolean> {
	const stream = createReadStream(file, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			let entry: FileEntry | undefined;
			try {
				entry = JSON.parse(line) as FileEntry;
			} catch {
				continue;
			}
			if (entry?.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant")) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		lines.close();
		stream.destroy();
	}
}

export class ManifestStore {
	readonly root: string;
	readonly key: string;
	readonly path: string;
	private items: ManifestEntry[] = [];
	private invalidEntries: unknown[] = [];
	private loaded = false;
	private revision = 0;
	private loading?: Promise<ManifestEntry[]>;
	private saving: Promise<void> = Promise.resolve();

	constructor(projectRoot: string, options: ManifestStoreOptions = {}) {
		this.root = canonical(projectRoot);
		this.key = manifestProjectKey(this.root);
		this.path = join(options.agentDir ?? getAgentDir(), "kasane", `${this.key}.json`);
	}

	get entries(): ManifestEntry[] {
		return this.items.map((entry) => ({ ...entry }));
	}

	get invalidEntryCount(): number {
		return this.invalidEntries.length;
	}

	has(sessionFile: string): boolean {
		return this.items.some((entry) => sameFile(entry.sessionFile, sessionFile));
	}

	/** Read the manifest from disk, validating root and schema and marking unavailable entries. */
	load(): Promise<ManifestEntry[]> {
		if (!this.loading) {
			this.loading = (async () => {
				// Drain until no new persist was queued while awaiting: a rename() may only reach
				// persist() after load() already captured the previous this.saving promise.
				let saving: Promise<void>;
				do {
					saving = this.saving;
					await saving;
				} while (this.saving !== saving);
				// Read synchronously with the loop exit so no persist can interleave here.
				const startRevision = this.revision;
				const snapshot = await this.readFromDisk();
				// Local add/remove/rename during the read are newer than this snapshot.
				if (this.revision === startRevision) {
					this.items = snapshot.items;
					this.invalidEntries = snapshot.invalidEntries;
				}
				this.loaded = true;
				return this.entries;
			})()
				.catch((error: unknown) => {
					// Keep the last visible entries, but revalidate before overwriting a damaged manifest.
					this.loaded = false;
					throw error;
				})
				.finally(() => {
					this.loading = undefined;
				});
		}
		return this.loading;
	}

	/** Add a persisted session with conversation. Throws on empty/unsaved sessions or duplicates. */
	async add(input: AddManifestEntryOptions): Promise<ManifestEntry> {
		await this.ensureLoaded();
		const sessionFile = normalizeFilePath(input.sessionFile);
		const title = cleanTitle(input.title);
		if (!title) throw new Error("Session title must not be empty");
		if (!existsSync(sessionFile)) throw new Error("Session file is not saved on disk yet");
		const header = SessionManager.peekHeader(sessionFile);
		if (!header) throw new Error("Session file has no valid header");
		if (input.sessionId !== undefined && input.sessionId !== header.id) {
			throw new Error(`Session id mismatch: expected ${input.sessionId}, found ${header.id}`);
		}
		if (!(await hasConversation(sessionFile))) throw new Error("Session has no conversation yet");
		// Re-check after the async read so concurrent add() calls cannot both pass.
		if (this.items.some((entry) => sameFile(entry.sessionFile, sessionFile))) {
			throw new Error("This session is already in the list");
		}
		const entry: ManifestEntry = {
			sessionFile,
			sessionId: header.id,
			title,
			addedAt: Date.now(),
			cwd: input.cwd ?? header.cwd,
			...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
			available: true,
		};
		this.items.push(entry);
		this.revision++;
		try {
			await this.persist();
		} catch (error) {
			this.items = this.items.filter((item) => item !== entry);
			this.revision++;
			throw error;
		}
		return { ...entry };
	}

	/** Remove an entry from the manifest only. Never deletes the session JSONL. */
	async remove(sessionFile: string): Promise<boolean> {
		await this.ensureLoaded();
		const index = this.items.findIndex((entry) => sameFile(entry.sessionFile, sessionFile));
		if (index === -1) return false;
		const [removed] = this.items.splice(index, 1);
		this.revision++;
		try {
			await this.persist();
		} catch (error) {
			if (removed) this.items.splice(index, 0, removed);
			this.revision++;
			throw error;
		}
		return true;
	}

	/** Rename the manager title only. Session file and sessionName stay untouched. */
	async rename(sessionFile: string, title: string): Promise<ManifestEntry> {
		await this.ensureLoaded();
		const nextTitle = cleanTitle(title);
		if (!nextTitle) throw new Error("Session title must not be empty");
		const entry = this.items.find((item) => sameFile(item.sessionFile, sessionFile));
		if (!entry) throw new Error("Session is not in the list");
		const previous = entry.title;
		entry.title = nextTitle;
		this.revision++;
		try {
			await this.persist();
		} catch (error) {
			entry.title = previous;
			this.revision++;
			throw error;
		}
		return { ...entry };
	}

	private async ensureLoaded(): Promise<void> {
		if (!this.loaded || this.loading) await this.load();
	}

	private invalidManifest(reason: string): Error {
		return new Error(
			`${reason} at ${this.path}. Move the file aside as a backup, reopen the manager and use A to rebuild the list from session history.`,
		);
	}

	private async readFromDisk(): Promise<ManifestSnapshot> {
		const content = await readFile(this.path, "utf8").catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		});
		if (content === undefined) return { items: [], invalidEntries: [] };
		let parsed: unknown;
		try {
			parsed = JSON.parse(content);
		} catch {
			throw this.invalidManifest("Invalid Kasane manifest JSON");
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw this.invalidManifest("Invalid Kasane manifest");
		}
		const data = parsed as Record<string, unknown>;
		if (typeof data.root !== "string" || canonical(data.root) !== this.root) {
			throw this.invalidManifest("Kasane manifest root does not match this project");
		}
		if (!Array.isArray(data.entries)) {
			throw this.invalidManifest("Kasane manifest entries must be an array");
		}

		const seen = new Set<string>();
		const snapshot: ManifestSnapshot = { items: [], invalidEntries: [] };
		for (const rawItem of data.entries) {
			try {
				const stored = parseStoredEntry(rawItem);
				if (stored) {
					const fileKey = getPathComparisonKey(stored.sessionFile);
					if (seen.has(fileKey)) continue;
					const availability = checkSessionAvailability(stored.sessionFile, stored.sessionId);
					snapshot.items.push({ ...stored, ...availability });
					seen.add(fileKey);
					continue;
				}
			} catch {
				// A malformed path can fail realpath even after the stored fields passed validation.
			}
			snapshot.invalidEntries.push(rawItem);
		}
		return snapshot;
	}

	private persist(): Promise<void> {
		// Snapshot synchronously so later mutations cannot alter a queued write.
		// Preserve malformed records so later saves keep the data available for manual repair.
		const manifest = { root: this.root, entries: [...this.items.map(toStoredEntry), ...this.invalidEntries] };
		const payload = `${JSON.stringify(manifest, null, 2)}\n`;
		const target = this.path;
		const next = this.saving.then(async () => {
			await mkdir(dirname(target), { recursive: true });
			const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
			await writeFile(temp, payload, "utf8");
			await rename(temp, target);
		});
		this.saving = next.catch(() => {});
		return next;
	}
}

function parseStoredEntry(rawItem: unknown): StoredEntry | undefined {
	if (typeof rawItem !== "object" || rawItem === null) return undefined;
	const { sessionFile, sessionId, title, addedAt, cwd, worktree } = rawItem as Record<string, unknown>;
	if (
		typeof sessionFile !== "string" ||
		!sessionFile ||
		sessionFile.includes("\0") ||
		typeof sessionId !== "string" ||
		!sessionId ||
		typeof title !== "string" ||
		!title.trim() ||
		typeof addedAt !== "number" ||
		!Number.isFinite(addedAt) ||
		(cwd !== undefined && typeof cwd !== "string") ||
		(worktree !== undefined && typeof worktree !== "string")
	) {
		return undefined;
	}
	return {
		sessionFile: normalizeFilePath(sessionFile),
		sessionId,
		title: title.trim(),
		addedAt,
		...(cwd !== undefined ? { cwd } : {}),
		...(worktree !== undefined ? { worktree } : {}),
	};
}
