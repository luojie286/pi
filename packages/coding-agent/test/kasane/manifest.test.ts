import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { checkSessionAvailability, ManifestStore } from "../../src/modes/interactive/kasane/manifest.ts";
import { canonical } from "../../src/modes/interactive/kasane/registry.ts";

const renameGate: {
	target: string;
	slots: Array<{ hold: Promise<void>; onEnter?: () => void }>;
} = { target: "", slots: [] };

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[0]) => {
			if (renameGate.target && String(to) === renameGate.target && renameGate.slots.length > 0) {
				const slot = renameGate.slots.shift()!;
				slot.onEnter?.();
				await slot.hold;
			}
			return actual.rename(from, to);
		},
	};
});

function setup() {
	const base = mkdtempSync(join(tmpdir(), "kasane manifest "));
	const agentDir = join(base, "agent");
	const root = join(base, "project a");
	const otherRoot = join(base, "project b");
	const sessionDir = join(root, "sessions");
	mkdirSync(root, { recursive: true });
	mkdirSync(otherRoot, { recursive: true });
	return {
		base,
		agentDir,
		root,
		otherRoot,
		sessionDir,
		cleanup: () => rmSync(base, { recursive: true, force: true }),
	};
}

function savedSession(root: string, sessionDir: string, text = "hello", name?: string) {
	const manager = SessionManager.create(root, sessionDir);
	if (name) manager.appendSessionInfo(name);
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage(`reply to ${text}`));
	return manager;
}

it("stores manifests per project under agentDir/kasane without persisting runtime flags", async () => {
	const s = setup();
	try {
		const a = new ManifestStore(s.root, { agentDir: s.agentDir });
		const b = new ManifestStore(s.otherRoot, { agentDir: s.agentDir });
		expect(a.key).toMatch(/^[0-9a-f]{16}$/);
		expect(a.path).toBe(join(s.agentDir, "kasane", `${a.key}.json`));
		expect(a.path).not.toBe(b.path);
		expect(await a.load()).toEqual([]);
		expect(existsSync(a.path)).toBe(false);

		const s1 = savedSession(s.root, s.sessionDir, "first", "Native A");
		const s2 = savedSession(s.root, s.sessionDir, "second");
		const s3 = savedSession(s.otherRoot, join(s.otherRoot, "sessions"), "other project");
		await a.add({ sessionFile: s1.getSessionFile()!, title: "任务一", sessionId: s1.getSessionId() });
		await a.add({ sessionFile: s2.getSessionFile()!, title: "任务二" });
		await b.add({ sessionFile: s3.getSessionFile()!, title: "B 的任务" });

		const reloaded = new ManifestStore(s.root, { agentDir: s.agentDir });
		const entries = await reloaded.load();
		expect(entries.map((entry) => entry.title)).toEqual(["任务一", "任务二"]);
		expect(entries[0]).toMatchObject({
			sessionId: s1.getSessionId(),
			sessionFile: realpathSync.native(s1.getSessionFile()!),
			available: true,
		});
		expect(typeof entries[0].addedAt).toBe("number");
		expect((await new ManifestStore(s.otherRoot, { agentDir: s.agentDir }).load()).map((e) => e.title)).toEqual([
			"B 的任务",
		]);

		const raw = JSON.parse(readFileSync(a.path, "utf8"));
		expect(raw.root).toBe(canonical(s.root));
		expect(raw.entries).toHaveLength(2);
		expect(raw.entries[0]).not.toHaveProperty("available");
		expect(raw.entries[0]).not.toHaveProperty("unavailableReason");
	} finally {
		s.cleanup();
	}
});

it("rejects unsaved, header-only and in-memory sessions without writing a manifest", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const empty = SessionManager.create(s.root, s.sessionDir);
		empty.appendSessionInfo("only setup");
		empty.appendModelChange("provider", "model");
		const emptyFile = empty.getSessionFile()!;
		expect(existsSync(emptyFile)).toBe(false);
		await expect(store.add({ sessionFile: emptyFile, title: "Empty" })).rejects.toThrow(/saved on disk/i);

		// Even if a header-only file exists on disk, it has no conversation.
		const headerOnly = join(s.sessionDir, "header-only.jsonl");
		mkdirSync(s.sessionDir, { recursive: true });
		writeFileSync(headerOnly, `${JSON.stringify(empty.getHeader())}\n`);
		await expect(store.add({ sessionFile: headerOnly, title: "Header only" })).rejects.toThrow(/no conversation/i);

		const missing = join(s.sessionDir, "missing.jsonl");
		await expect(store.add({ sessionFile: missing, title: "Missing" })).rejects.toThrow(/saved on disk/i);
		expect(checkSessionAvailability(missing, "whatever").available).toBe(false);
		expect(existsSync(store.path)).toBe(false);
	} finally {
		s.cleanup();
	}
});

it("deduplicates by canonical sessionFile including concurrent adds", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const s1 = savedSession(s.root, s.sessionDir, "one");
		const file = s1.getSessionFile()!;
		const alias = join(dirname(file), "..", basename(dirname(file)), ".", basename(file));
		await store.add({ sessionFile: alias, title: "First" });
		expect(store.has(file)).toBe(true);
		await expect(store.add({ sessionFile: file, title: "Second" })).rejects.toThrow(/already/i);

		const fresh = await new ManifestStore(s.root, { agentDir: s.agentDir }).load();
		expect(fresh).toHaveLength(1);
		expect(fresh[0].title).toBe("First");

		// s2 is not in the manifest yet: racing two aliases of it must admit exactly one.
		const s2 = savedSession(s.root, s.sessionDir, "two");
		const s2File = s2.getSessionFile()!;
		const s2Alias = join(dirname(s2File), "..", basename(dirname(s2File)), basename(s2File));
		const concurrent = new ManifestStore(s.root, { agentDir: s.agentDir });
		const results = await Promise.allSettled([
			concurrent.add({ sessionFile: s2File, title: "Again A" }),
			concurrent.add({ sessionFile: s2Alias, title: "Again B" }),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);

		const after = await new ManifestStore(s.root, { agentDir: s.agentDir }).load();
		expect(after.map((entry) => entry.sessionId).sort()).toEqual([s1.getSessionId(), s2.getSessionId()].sort());
	} finally {
		s.cleanup();
	}
});

it("marks missing, mismatched and corrupt entries unavailable without deleting them", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const s1 = savedSession(s.root, s.sessionDir, "one");
		const s2 = savedSession(s.root, s.sessionDir, "two");
		const s3 = savedSession(s.root, s.sessionDir, "three");
		const s4 = savedSession(s.root, s.sessionDir, "four");
		const all = [s1, s2, s3, s4];
		for (const [i, m] of all.entries()) {
			await store.add({ sessionFile: m.getSessionFile()!, sessionId: m.getSessionId(), title: `Task ${i + 1}` });
		}
		const [f1, f2, f3, f4] = all.map((m) => m.getSessionFile()!);
		// Use unlinkSync: fs.rmSync on a file silently leaves it behind on Node 24.12 / Windows.
		unlinkSync(f1);
		writeFileSync(f2, readFileSync(f3, "utf8")); // valid header, different session id
		writeFileSync(f4, "not json at all\n");

		const loader = new ManifestStore(s.root, { agentDir: s.agentDir });
		const loaded = await loader.load();
		expect(loaded).toHaveLength(4);
		const byId = (id: string) => loaded.find((entry) => entry.sessionId === id)!;
		expect(byId(s1.getSessionId())).toMatchObject({ available: false });
		expect(byId(s1.getSessionId()).unavailableReason).toMatch(/not found/i);
		expect(byId(s2.getSessionId())).toMatchObject({ available: false });
		expect(byId(s2.getSessionId()).unavailableReason).toMatch(/mismatch/i);
		expect(byId(s4.getSessionId()).unavailableReason).toMatch(/header/i);
		expect(byId(s3.getSessionId()).available).toBe(true);

		// load() never silently rewrites or drops invalid entries from disk.
		expect(JSON.parse(readFileSync(store.path, "utf8")).entries).toHaveLength(4);

		// Unavailable (even missing) entries can be removed; session files are never deleted by remove().
		expect(await loader.remove(f1)).toBe(true);
		expect(await loader.remove(f1)).toBe(false);
		expect(await loader.remove(f3)).toBe(true);
		expect(existsSync(f3)).toBe(true);
		expect((await new ManifestStore(s.root, { agentDir: s.agentDir }).load()).map((e) => e.sessionId)).toEqual([
			s2.getSessionId(),
			s4.getSessionId(),
		]);
	} finally {
		s.cleanup();
	}
});

it("keeps manager title independent of sessionName and never writes the session file", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const manager = savedSession(s.root, s.sessionDir, "hello", "Native Session Name");
		const file = manager.getSessionFile()!;
		const beforeBytes = readFileSync(file, "utf8");

		await store.add({ sessionFile: file, sessionId: manager.getSessionId(), title: "Manager Title" });
		const renamed = await store.rename(file, "  新管理器名\nTask Two  ");
		expect(renamed.title).toBe("新管理器名 Task Two");
		expect(readFileSync(file, "utf8")).toBe(beforeBytes);
		expect(manager.getSessionName()).toBe("Native Session Name");
		expect(SessionManager.open(file).getSessionName()).toBe("Native Session Name");

		await expect(store.rename(file, " \n ")).rejects.toThrow(/empty/i);
		const extra = savedSession(s.root, s.sessionDir).getSessionFile()!;
		await expect(store.add({ sessionFile: extra, sessionId: "wrong", title: "x" })).rejects.toThrow(/mismatch/i);
		const reloaded = await new ManifestStore(s.root, { agentDir: s.agentDir }).load();
		expect(reloaded[0].title).toBe("新管理器名 Task Two");
	} finally {
		s.cleanup();
	}
});

it("does not overwrite local mutations that happen while a background load() is in flight", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const m1 = savedSession(s.root, s.sessionDir, "one");
		const m2 = savedSession(s.root, s.sessionDir, "two");
		await store.add({ sessionFile: m1.getSessionFile()!, title: "First" });
		await store.add({ sessionFile: m2.getSessionFile()!, title: "Second" });

		const pendingLoad = store.load();
		const removed = store.remove(m1.getSessionFile()!);
		const added = store.add({
			sessionFile: savedSession(s.root, s.sessionDir, "three").getSessionFile()!,
			title: "Third",
		});
		await Promise.all([pendingLoad, removed, added]);
		expect(store.entries.map((e) => e.title).sort()).toEqual(["Second", "Third"]);
		expect((await new ManifestStore(s.root, { agentDir: s.agentDir }).load()).map((e) => e.title).sort()).toEqual([
			"Second",
			"Third",
		]);
	} finally {
		s.cleanup();
	}
});

it("does not overwrite a local mutation whose persist is still writing when load() starts", async () => {
	const s = setup();
	const release = Promise.withResolvers<void>();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const file = savedSession(s.root, s.sessionDir, "hello").getSessionFile()!;
		await store.add({ sessionFile: file, title: "Old Title" });

		const entered = Promise.withResolvers<void>();
		renameGate.target = store.path;
		renameGate.slots.push({ hold: release.promise, onEnter: () => entered.resolve() });

		const renaming = store.rename(file, "New Title");
		await entered.promise;
		// Memory and revision already reflect New Title, but disk still has Old Title.
		expect(store.entries[0].title).toBe("New Title");
		expect(JSON.parse(readFileSync(store.path, "utf8")).entries[0].title).toBe("Old Title");

		const loading = store.load();
		await new Promise((resolve) => setTimeout(resolve, 30));
		release.resolve();
		await Promise.all([renaming, loading]);

		expect(store.entries[0].title).toBe("New Title");
		expect(JSON.parse(readFileSync(store.path, "utf8")).entries[0].title).toBe("New Title");
	} finally {
		renameGate.target = "";
		renameGate.slots = [];
		release.resolve();
		s.cleanup();
	}
});

it("does not mix an earlier saving promise with a later revision when load() is called in the same turn as rename()", async () => {
	const s = setup();
	const holdFirst = Promise.withResolvers<void>();
	const holdSecond = Promise.withResolvers<void>();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const file = savedSession(s.root, s.sessionDir, "hello").getSessionFile()!;
		await store.add({ sessionFile: file, title: "Initial" });

		const enteredFirst = Promise.withResolvers<void>();
		renameGate.target = store.path;
		renameGate.slots.push(
			{ hold: holdFirst.promise, onEnter: () => enteredFirst.resolve() },
			{ hold: holdSecond.promise },
		);

		// First write is already in flight as this.saving (will land "Middle Title" on disk).
		const renameMiddle = store.rename(file, "Middle Title");
		await enteredFirst.promise;

		// Same synchronous turn: rename() pauses at its first await; load() captures the current (Middle) saving.
		const renameNew = store.rename(file, "New Title");
		const loading = store.load();

		// Let rename() resume first (bump revision and queue "New Title" after Middle) before releasing Middle's write.
		// Persist is serialized, so only the in-memory update can complete before holdFirst is released.
		await vi.waitFor(() => expect(store.entries[0].title).toBe("New Title"));

		// Middle lands on disk first while "New Title" is still held before atomic rename.
		holdFirst.resolve();
		await new Promise((resolve) => setTimeout(resolve, 30));
		holdSecond.resolve();
		await Promise.all([renameMiddle, renameNew, loading]);

		expect(store.entries[0].title).toBe("New Title");
		expect(JSON.parse(readFileSync(store.path, "utf8")).entries[0].title).toBe("New Title");
	} finally {
		renameGate.target = "";
		renameGate.slots = [];
		holdFirst.resolve();
		holdSecond.resolve();
		s.cleanup();
	}
});

it("explains how to recover an unreadable manifest and protects it from writes", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const session = savedSession(s.root, s.sessionDir);
		await store.add({ sessionFile: session.getSessionFile()!, title: "Valid" });
		const good = readFileSync(store.path, "utf8");

		const wrongRoot = JSON.stringify({ root: s.otherRoot, entries: [] });
		writeFileSync(store.path, wrongRoot);
		await expect(store.load()).rejects.toThrow(/root/i);
		expect(readFileSync(store.path, "utf8")).toBe(wrongRoot);

		// Equivalent path spelling with .. still matches canonical root.
		const parsed = JSON.parse(good);
		parsed.root = join(s.root, "..", basename(s.root), ".");
		writeFileSync(store.path, JSON.stringify(parsed));
		expect(await new ManifestStore(s.root, { agentDir: s.agentDir }).load()).toHaveLength(1);

		writeFileSync(store.path, "{broken");
		await expect(store.load()).rejects.toThrow(/invalid Kasane manifest JSON.*backup/i);
		await expect(store.rename(session.getSessionFile()!, "Never written")).rejects.toThrow(/backup/i);
		expect(readFileSync(store.path, "utf8")).toBe("{broken");
	} finally {
		s.cleanup();
	}
});

it("loads valid manifest entries and preserves malformed records through subsequent edits", async () => {
	const s = setup();
	try {
		const store = new ManifestStore(s.root, { agentDir: s.agentDir });
		const first = savedSession(s.root, s.sessionDir, "first").getSessionFile()!;
		const next = savedSession(s.root, s.sessionDir, "next").getSessionFile()!;
		await store.add({ sessionFile: first, title: "Valid" });
		const raw = JSON.parse(readFileSync(store.path, "utf8"));
		const malformed = [{ ...raw.entries[0], title: "" }, { sessionFile: 123 }, null];
		raw.entries.unshift(...malformed);
		writeFileSync(store.path, JSON.stringify(raw));

		expect((await store.load()).map((entry) => entry.title)).toEqual(["Valid"]);
		expect(store.invalidEntryCount).toBe(3);
		await store.rename(first, "Renamed");
		await store.add({ sessionFile: next, title: "Added" });
		await store.remove(first);
		expect(JSON.parse(readFileSync(store.path, "utf8")).entries.slice(1)).toEqual(malformed);
		expect((await store.load()).map((entry) => entry.title)).toEqual(["Added"]);
	} finally {
		s.cleanup();
	}
});
