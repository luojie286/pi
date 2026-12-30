// vitest: isolated (InteractiveMode owns global theme and keybindings)
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { KasaneHost } from "../../src/modes/interactive/kasane/host.ts";
import { ManifestStore } from "../../src/modes/interactive/kasane/manifest.ts";
import { label } from "../../src/modes/interactive/kasane/status.ts";
import { initTheme, setTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { loadAllHighlightLanguages } from "../../src/utils/syntax-highlight.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "../suite/harness.ts";
import { FakeTerminal } from "./fake-terminal.ts";

const toggle = "\x1b[17~";
const enter = "\r";
const esc = "\x1b";
const tab = "\t";
const down = "\x1b[B";
const paste = (value: string) => `\x1b[200~${value}\x1b[201~`;

function plain(chunks: string[]): string {
	return chunks
		.join("")
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

function writeSeedSession(
	root: string,
	sessionDir: string,
	text: string,
	sessionName?: string,
	timestamp = Date.now(),
) {
	const manager = SessionManager.create(root, sessionDir);
	if (sessionName) manager.appendSessionInfo(sessionName);
	manager.appendMessage({ role: "user", content: text, timestamp });
	manager.appendMessage(fauxAssistantMessage(`reply to ${text}`));
	return manager;
}

async function startHost(
	options: {
		storage?: "memory" | "disk";
		firstSessionFrom?: (env: { cwd: string; sessionDir: string }) => SessionManager;
		prepare?: (env: { cwd: string; sessionDir: string }) => Promise<void> | void;
		closeTimeoutMs?: number;
		extensionFactories?: NonNullable<Parameters<typeof createHarness>[0]>["extensionFactories"];
		beforeCreateHarness?: (index: number) => Promise<void> | void;
	} = {},
) {
	const cwd = mkdtempSync(join(tmpdir(), "kasane project "));
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	initTheme("dark");
	const sessionDir = join(cwd, "session history");
	mkdirSync(sessionDir, { recursive: true });
	await options.prepare?.({ cwd, sessionDir });

	const created: Harness[] = [];
	const factory: CreateAgentSessionRuntimeFactory = async ({ sessionManager }) => {
		if (options.beforeCreateHarness && created.length > 0) await options.beforeCreateHarness(created.length);
		const harness = await createHarness({
			sessionManager,
			provider: `host-${created.length}`,
			settings: { quietStartup: true, retry: { enabled: true, maxRetries: 2, baseDelayMs: 200 } },
			...(options.extensionFactories ? { extensionFactories: options.extensionFactories } : {}),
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
			options.firstSessionFrom?.({ cwd, sessionDir }) ??
			(options.storage === "disk" ? SessionManager.create(cwd, sessionDir) : SessionManager.inMemory(cwd)),
	});
	const device = new FakeTerminal();
	const host = new KasaneHost(first, factory, device, {
		...(options.closeTimeoutMs !== undefined ? { closeTimeoutMs: options.closeTimeoutMs } : {}),
	});
	const send = (...keys: string[]) => {
		for (const key of keys) device.input?.(key);
	};
	const activeRow = () => host.rows().find((row) => row.active);
	const rowByTitle = (title: string) => host.rows().find((row) => row.title === title);
	const ready = async (index: number) =>
		vi.waitFor(
			() => {
				const item = created[index];
				expect(item).toBeDefined();
				expect(host.foregroundSessionId).toBe(item.session.sessionId);
				expect(host.foregroundStatus?.phase).toBe("ready");
			},
			{ timeout: 5000, interval: 10 },
		);
	const closePanel = () => {
		if (host.panelOpen) send(esc);
	};
	const openFreshPanel = () => {
		closePanel();
		send(toggle);
	};
	/** Open a fresh panel and pick the unique row matching title (search then Enter). */
	const openRow = (title: string) => {
		openFreshPanel();
		send("/", paste(title), enter, enter);
	};
	/** Leave a fresh panel open with a single matching row selected for action keys. */
	const selectRow = (title: string) => {
		openFreshPanel();
		send("/", paste(title), enter);
	};
	const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
	const before = process.listenerCount("SIGTERM");
	const run = host.run({});
	run.catch(() => {});
	const cleanup = async () => {
		await host.quit();
		await run.catch(() => {});
		for (const harness of created) harness.cleanup();
		vi.unstubAllEnvs();
		rmSync(cwd, { recursive: true, force: true });
	};
	try {
		await Promise.race([
			ready(0),
			run.then(() => {
				throw Error("host stopped during startup");
			}),
		]);
		return {
			cwd,
			sessionDir,
			created,
			host,
			device,
			send,
			ready,
			activeRow,
			rowByTitle,
			openRow,
			selectRow,
			closePanel,
			settle,
			before,
			run,
			cleanup,
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}

it("restores manifest at startup without starting runtimes, runs entries in background and keeps temporary sessions out of the panel", async () => {
	let alphaManager: SessionManager | undefined;
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			alphaManager = writeSeedSession(cwd, sessionDir, "alpha question");
			const beta = writeSeedSession(cwd, sessionDir, "beta question");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: alphaManager.getSessionFile()!, title: "Alpha Task" });
			await store.add({ sessionFile: beta.getSessionFile()!, title: "Beta Task" });
		},
	});
	const alphaGate = Promise.withResolvers<void>();
	try {
		expect(s.host.rows().map((r) => r.title)).toEqual(["Alpha Task", "Beta Task"]);
		expect(s.host.rows().every((r) => r.status.phase === "not_started")).toBe(true);
		expect(s.created).toHaveLength(1);
		expect(s.host.foregroundSessionId).toBe(s.created[0].session.sessionId);
		expect(s.activeRow()).toBeUndefined();

		s.device.writes = [];
		s.send(toggle);
		await s.settle();
		const panelText = plain(s.device.writes);
		expect(panelText).toContain("Alpha Task");
		expect(panelText).toContain("not started");
		expect(panelText).toContain("read-only");
		expect(panelText).not.toContain("writer");
		s.send(esc);
		expect(s.host.foregroundSessionId).toBe(s.created[0].session.sessionId);

		s.openRow("Alpha Task");
		await s.ready(1);
		expect(s.activeRow()?.title).toBe("Alpha Task");
		expect(s.created[1].session.sessionName).toBeUndefined();
		expect(s.created[1].session.getActiveToolNames()).toContain("write");
		expect(alphaManager?.getSessionName()).toBeUndefined();

		s.created[1].setResponses([
			async () => {
				await alphaGate.promise;
				return fauxAssistantMessage("alpha finished");
			},
		]);
		s.send(paste("work on alpha"), enter);
		await vi.waitFor(() => expect(s.activeRow()?.status.runOpen).toBe(true));

		s.openRow("Beta Task");
		await s.ready(2);
		expect(s.rowByTitle("Beta Task")?.active).toBe(true);
		expect(s.rowByTitle("Alpha Task")?.status.runOpen).toBe(true);

		// /new opens a temporary session not shown in the list; Alpha keeps running.
		s.send(paste("/new"), enter);
		await s.ready(3);
		expect(s.host.foregroundSessionId).toBe(s.created[3].session.sessionId);
		expect(s.host.rows()).toHaveLength(2);
		expect(s.activeRow()).toBeUndefined();
		expect(s.rowByTitle("Alpha Task")?.status.runOpen).toBe(true);

		alphaGate.resolve();
		await vi.waitFor(() => expect(s.rowByTitle("Alpha Task")?.status.unread).toBe(true));
		expect(getAssistantTexts(s.created[1])).toEqual(["alpha finished"]);
		expect(s.host.foregroundSessionId).toBe(s.created[3].session.sessionId);
	} finally {
		alphaGate.resolve();
		await s.cleanup();
	}
}, 20000);

it("maps the command-line startup session to its manifest entry when the file is listed", async () => {
	let savedFile = "";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const saved = writeSeedSession(cwd, sessionDir, "startup listed session", "CLI Session Name");
			savedFile = saved.getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: savedFile, title: "Startup Bound Title" });
		},
		firstSessionFrom: () => SessionManager.open(savedFile),
	});
	try {
		expect(s.created).toHaveLength(1);
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0]).toMatchObject({ title: "Startup Bound Title", active: true });
		expect(s.host.rows()[0].status.phase).toBe("ready");
		expect(s.created[0].session.sessionName).toBe("CLI Session Name");
	} finally {
		await s.cleanup();
	}
}, 20000);

it("reads panel rows from memory without resolving paths on the filesystem", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const manager = writeSeedSession(cwd, sessionDir, "saved task");
			await new ManifestStore(cwd, { agentDir: cwd }).add({ sessionFile: manager.getSessionFile()!, title: "Task" });
		},
	});
	try {
		const resolvePath = vi.spyOn(realpathSync, "native");
		try {
			expect(s.host.rows().map((row) => row.title)).toEqual(["Task"]);
			expect(resolvePath).not.toHaveBeenCalled();
		} finally {
			resolvePath.mockRestore();
		}
	} finally {
		await s.cleanup();
	}
});

it("keeps a selected live session in the foreground when an older startup finishes", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const store = new ManifestStore(cwd, { agentDir: cwd });
			for (const title of ["Background task", "Current task"]) {
				const manager = writeSeedSession(cwd, sessionDir, title);
				await store.add({ sessionFile: manager.getSessionFile()!, title });
			}
		},
		beforeCreateHarness: async (index) => {
			if (index !== 3) return;
			entered.resolve();
			await release.promise;
		},
	});
	try {
		s.openRow("Background task");
		await s.ready(1);
		s.openRow("Current task");
		await s.ready(2);

		s.send(paste("/new"), enter);
		await entered.promise;
		s.openRow("Background task");
		await s.ready(1);

		release.resolve();
		await vi.waitFor(() => expect(s.created).toHaveLength(4));
		await s.settle();
		expect(s.activeRow()?.title).toBe("Background task");
	} finally {
		release.resolve();
		await s.cleanup();
	}
});

it("preserves the newer temporary session and its draft when an older startup finishes last", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let firstChild = true;
	const s = await startHost({
		beforeCreateHarness: async () => {
			if (!firstChild) return;
			firstChild = false;
			entered.resolve();
			await release.promise;
		},
	});
	try {
		s.send(paste("/new"), enter);
		await entered.promise;
		s.send(paste("/new"), enter);
		await s.ready(1);
		const current = s.created[1].session;
		s.send(paste("Keep this draft"));

		release.resolve();
		await vi.waitFor(() => expect(s.created).toHaveLength(3));
		await s.settle();
		expect(s.host.foregroundSessionId).toBe(current.sessionId);
		expect(current.extensionRunner.getUIContext().getEditorText()).toBe("Keep this draft");
	} finally {
		release.resolve();
		await s.cleanup();
	}
});

it("uses the new manager title immediately when adding the current session", async () => {
	const s = await startHost({
		storage: "disk",
		firstSessionFrom: ({ cwd, sessionDir }) => writeSeedSession(cwd, sessionDir, "add me", "Native title"),
	});
	try {
		s.device.writes = [];
		s.send(toggle, "a");
		await vi.waitFor(() => {
			const output = plain(s.device.writes);
			expect(output).toContain("Add Session to Kasane");
			expect(output).toContain("Native title");
		});
		s.send(enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Manager title"));
		s.device.writes = [];
		s.send(paste("New manager title"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Foreground: New manager title"));
		expect(s.activeRow()?.title).toBe("New manager title");
		expect(s.created[0].session.sessionName).toBe("Native title");
	} finally {
		await s.cleanup();
	}
});

it("removes non-current entries by destroying the runtime, and removing current keeps the session unmanaged", async () => {
	let alphaFile = "";
	let betaFile = "";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "alpha remove test");
			const b = writeSeedSession(cwd, sessionDir, "beta remove test");
			alphaFile = a.getSessionFile()!;
			betaFile = b.getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: alphaFile, title: "Alpha Remove" });
			await store.add({ sessionFile: betaFile, title: "Beta Remove" });
		},
	});
	try {
		s.openRow("Alpha Remove");
		await s.ready(1);
		const alpha = s.created[1];
		s.openRow("Beta Remove");
		await s.ready(2);
		const beta = s.created[2];
		expect(s.activeRow()?.title).toBe("Beta Remove");

		s.selectRow("Alpha Remove");
		s.send("m");
		await vi.waitFor(() => expect(s.host.rows()).toHaveLength(1));
		await vi.waitFor(() => expect(alpha.session.isIdle).toBe(true));
		expect(existsSync(alphaFile)).toBe(true);
		expect(s.host.foregroundSessionId).toBe(beta.session.sessionId);
		const onDisk = await SessionManager.list(s.cwd, s.sessionDir);
		expect(onDisk.some((info) => info.path === alphaFile)).toBe(true);

		s.selectRow("Beta Remove");
		s.send("\x1b[3~"); // Delete key also removes
		await vi.waitFor(() => expect(s.host.rows()).toHaveLength(0));
		expect(s.host.foregroundSessionId).toBe(beta.session.sessionId);
		expect(existsSync(betaFile)).toBe(true);

		beta.setResponses([fauxAssistantMessage("still working after removal")]);
		s.send(esc, paste("hello again"), enter);
		await vi.waitFor(() => expect(getAssistantTexts(beta)).toContain("still working after removal"));
		expect(s.host.rows()).toHaveLength(0);
		expect(s.host.foregroundSessionId).toBe(beta.session.sessionId);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("adds only project sessions with conversation via A, and R changes manager title without touching sessionName", async () => {
	let nativeFile = "";
	let otherDir = "";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const native = writeSeedSession(cwd, sessionDir, "body text for native", "NativeName");
			nativeFile = native.getSessionFile()!;
			const zero = SessionManager.create(cwd, sessionDir);
			const headerOnly = join(sessionDir, "zero-message-session.jsonl");
			const infoEntry = {
				type: "session_info",
				id: "info-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				name: "ZeroMessageSetup",
			};
			writeFileSync(headerOnly, `${JSON.stringify(zero.getHeader())}\n${JSON.stringify(infoEntry)}\n`);

			otherDir = mkdtempSync(join(tmpdir(), "kasane other project "));
			writeSeedSession(otherDir, join(otherDir, "sessions"), "OTHER_PROJECT_SECRET_TEXT");
		},
	});
	try {
		s.device.writes = [];
		s.send(toggle, "a");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("NativeName"));
		const rendered = plain(s.device.writes);
		expect(rendered).toContain("Add Session to Kasane");
		expect(rendered).not.toContain("ZeroMessageSetup");
		expect(rendered).not.toContain("OTHER_PROJECT_SECRET_TEXT");
		expect(rendered).not.toContain("○ All");

		s.device.writes = [];
		s.send(tab);
		await s.settle();
		expect(plain(s.device.writes)).not.toContain("Resume Session (All)");
		expect(plain(s.device.writes)).not.toContain("OTHER_PROJECT_SECRET_TEXT");

		// Select the single matching session without relying on paste timing: filter with plain chars.
		s.send(paste("NativeName"));
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("NativeName"));
		s.device.writes = [];
		s.send(enter); // Enter in selector submits selected session via tui.select.confirm
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Manager title"));
		s.device.writes = [];
		s.send(paste("Managed One"), enter);
		await vi.waitFor(() => expect(s.host.rows()).toHaveLength(1));
		expect(s.host.rows()[0]).toMatchObject({ title: "Managed One" });
		expect(s.host.rows()[0].status.phase).toBe("not_started");
		expect(s.created).toHaveLength(1);
		expect(SessionManager.open(nativeFile).getSessionName()).toBe("NativeName");

		s.openRow("Managed One");
		await s.ready(1);
		expect(s.activeRow()?.title).toBe("Managed One");
		expect(s.created[1].session.sessionName).toBe("NativeName");

		s.device.writes = [];
		s.send(toggle, "r");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("rename title"));
		for (let i = 0; i < 30; i++) s.send("\x1b[3~"); // forward-delete prefill at cursor 0
		s.send(paste("Renamed Manager Title"), enter);
		await vi.waitFor(() => expect(s.activeRow()?.title).toBe("Renamed Manager Title"));
		expect(s.created[1].session.sessionName).toBe("NativeName");
		expect(SessionManager.open(nativeFile).getSessionName()).toBe("NativeName");

		// /resume Ctrl+R renames sessionName only; panel still shows manager title.
		s.closePanel();
		s.device.writes = [];
		s.send(paste("/resume"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Resume Session"));
		s.send(paste("NativeName"));
		await s.settle();
		s.device.writes = [];
		s.send("\x12"); // Ctrl+R (app.session.rename)
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Rename Session"));
		for (let i = 0; i < 40; i++) s.send("\x1b[3~");
		s.send(paste("Native Renamed"), enter);
		await vi.waitFor(() => expect(s.created[1].session.sessionName).toBe("Native Renamed"));
		s.send(esc);
		await s.settle();
		expect(s.rowByTitle("Renamed Manager Title")).toBeDefined();
		expect(s.activeRow()?.title).toBe("Renamed Manager Title");
	} finally {
		await s.cleanup();
		if (otherDir) rmSync(otherDir, { recursive: true, force: true });
	}
}, 20000);

it("X interrupts like native Esc (restores queue to editor, aborts turn) and keeps the entry in the manifest", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const m = writeSeedSession(cwd, sessionDir, "interrupt seed");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: m.getSessionFile()!, title: "Interruptible Task" });
		},
	});
	try {
		s.openRow("Interruptible Task");
		await s.ready(1);
		const tabItem = s.created[1];
		tabItem.setResponses([
			async (_, opts) => {
				if (!opts?.signal?.aborted)
					await new Promise<void>((resolve) =>
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
					);
				return fauxAssistantMessage("interrupted", { stopReason: "aborted" });
			},
		]);
		s.send(paste("start long turn"), enter);
		await vi.waitFor(() => expect(s.activeRow()?.status.runOpen).toBe(true));
		s.send(paste("queued while streaming"), enter);
		await vi.waitFor(() => expect(tabItem.session.pendingMessageCount).toBeGreaterThan(0));

		s.selectRow("Interruptible Task");
		s.send("x");
		await vi.waitFor(() => expect(s.activeRow()?.status.lastResult).toBe("aborted"));
		await vi.waitFor(() =>
			expect(tabItem.session.extensionRunner.getUIContext().getEditorText()).toContain("queued while streaming"),
		);
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0].title).toBe("Interruptible Task");
		s.send(esc);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("W toggles per-session manual read-only (default off) while all sessions keep write tools by default", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "readonly a");
			const b = writeSeedSession(cwd, sessionDir, "readonly b");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a.getSessionFile()!, title: "RO Alpha" });
			await store.add({ sessionFile: b.getSessionFile()!, title: "RO Beta" });
		},
	});
	try {
		s.openRow("RO Alpha");
		await s.ready(1);
		const alpha = s.created[1];
		expect(alpha.session.getActiveToolNames()).toContain("write");

		s.selectRow("RO Beta");
		s.send("w");
		expect(s.rowByTitle("RO Beta")?.readOnly).toBe(true);
		s.send(esc);

		s.openRow("RO Beta");
		await s.ready(2);
		const beta = s.created[2];
		expect(beta.session.getActiveToolNames()).not.toContain("write");
		expect(alpha.session.getActiveToolNames()).toContain("write");

		s.selectRow("RO Beta");
		s.send("w");
		await vi.waitFor(() => expect(s.rowByTitle("RO Beta")?.readOnly).toBe(false));
		expect(beta.session.getActiveToolNames()).toContain("write");

		s.selectRow("RO Alpha");
		s.send("w");
		expect(alpha.session.getActiveToolNames()).not.toContain("write");
		s.send("w");
		expect(alpha.session.getActiveToolNames()).toContain("write");
		s.send(esc);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("/resume in manager mode is project-only, keeps running list entries alive, and opens selection as temporary session", async () => {
	const alphaGate = Promise.withResolvers<void>();
	let otherDir = "";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "alpha background runner");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a.getSessionFile()!, title: "Resume Alpha" });
			writeSeedSession(cwd, sessionDir, "FirstTempMarker");
			writeSeedSession(cwd, sessionDir, "SecondTempMarker");
			otherDir = mkdtempSync(join(tmpdir(), "kasane resume other "));
			writeSeedSession(otherDir, join(otherDir, "sessions"), "OtherProjectOnlyMarker");
		},
	});
	try {
		s.openRow("Resume Alpha");
		await s.ready(1);
		const alpha = s.created[1];
		alpha.setResponses([
			async () => {
				await alphaGate.promise;
				return fauxAssistantMessage("alpha background done");
			},
		]);
		s.send(paste("alpha run in background"), enter);
		await vi.waitFor(() => expect(s.activeRow()?.status.runOpen).toBe(true));

		const openResumeAndPick = async (marker: string) => {
			s.device.writes = [];
			s.send(paste("/resume"), enter);
			await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Resume Session (Current Folder)"));
			await vi.waitFor(() => expect(plain(s.device.writes)).toContain(marker));
			const beforePick = plain(s.device.writes);
			expect(beforePick).not.toContain("Resume Session (All)");
			expect(beforePick).not.toContain("OtherProjectOnlyMarker");
			s.device.writes = [];
			s.send(paste(marker), enter);
			await s.settle();
		};

		await openResumeAndPick("FirstTempMarker");
		await s.ready(2);
		const firstTemp = s.created[2];
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0].title).toBe("Resume Alpha");
		expect(s.host.rows()[0].status.runOpen).toBe(true);

		await openResumeAndPick("SecondTempMarker");
		await s.ready(3);
		expect(s.host.foregroundSessionId).toBe(s.created[3].session.sessionId);
		expect(s.host.foregroundSessionId).not.toBe(firstTemp.session.sessionId);
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0].status.runOpen).toBe(true);

		// Fork/clone/import stay rejected; ! shell is not blocked by a global write owner.
		const foreground = s.created[3].session;
		const shell = vi
			.spyOn(foreground, "executeBash")
			.mockResolvedValue({ output: "ok", exitCode: 0, cancelled: false, truncated: false });
		const editor = foreground.extensionRunner.getUIContext();
		for (const text of ["/import missing.jsonl", "!echo allowed"]) {
			editor.setEditorText(text);
			s.send(enter);
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(s.host.foregroundSessionId).toBe(foreground.sessionId);
		expect(shell).toHaveBeenCalledWith("echo allowed", expect.anything(), expect.anything());
		expect(s.host.rows()).toHaveLength(1);

		alphaGate.resolve();
		await vi.waitFor(() => expect(getAssistantTexts(alpha)).toContain("alpha background done"));
	} finally {
		alphaGate.resolve();
		await s.cleanup();
		if (otherDir) rmSync(otherDir, { recursive: true, force: true });
	}
}, 20000);

it("supports /clone and /fork into temporary foreground sessions without adding them to the list", async () => {
	let baseFile = "";
	const forkPrompt = "fork point one unique marker";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const base = writeSeedSession(cwd, sessionDir, "base question", "Base Session Name");
			base.appendMessage({ role: "user", content: forkPrompt, timestamp: Date.now() + 1000 });
			baseFile = base.getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: baseFile, title: "Clone Base" });
		},
	});
	try {
		s.openRow("Clone Base");
		await s.ready(1);
		const originalSessionId = s.created[1].session.sessionId;

		// /clone creates a new session file opened as a temporary foreground session; list unchanged.
		s.device.writes = [];
		s.send(paste("/clone"), enter);
		await s.ready(2);
		const clone = s.created[2];
		expect(s.host.foregroundSessionId).toBe(clone.session.sessionId);
		expect(s.host.foregroundSessionId).not.toBe(originalSessionId);
		expect(clone.session.sessionId).not.toBe(originalSessionId);
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0].title).toBe("Clone Base");
		const cloneFile = clone.session.sessionManager.getSessionFile()!;
		expect(cloneFile).not.toBe(baseFile);
		expect(existsSync(cloneFile)).toBe(true);
		expect(existsSync(baseFile)).toBe(true);
		// Native sessionName is preserved as in Pi, but the manager title is never copied (not in list).
		expect(clone.session.sessionName).toBe("Base Session Name");
		expect(s.host.rows().some((r) => r.title === clone.session.sessionName)).toBe(false);
		const cloneUserTexts = clone.session.sessionManager
			.buildSessionContext()
			.messages.filter((m) => m.role === "user")
			.map(getMessageText);
		expect(cloneUserTexts.some((t) => t.includes("base question"))).toBe(true);
		expect(cloneUserTexts.some((t) => t.includes(forkPrompt))).toBe(true);

		// Switch back to the original listed session: its runtime is reused, still intact.
		s.openRow("Clone Base");
		await s.ready(1);
		expect(s.host.foregroundSessionId).toBe(originalSessionId);
		expect(s.created).toHaveLength(3);

		// /fork shows the native user-message selector; the chosen point opens as a temporary session.
		s.device.writes = [];
		s.send(paste("/fork"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain(forkPrompt));
		const expectedList = s.created[1].session.getUserMessagesForForking();
		const last = expectedList[expectedList.length - 1]!;
		expect(last.text).toContain(forkPrompt);
		s.device.writes = [];
		s.send(enter); // selector pre-selects the last user message
		await s.ready(3);
		const forked = s.created[3];
		expect(s.host.foregroundSessionId).toBe(forked.session.sessionId);
		expect(s.host.rows()).toHaveLength(1);
		expect(s.host.rows()[0].title).toBe("Clone Base");
		// Native fork prefills the chosen message text and branches before it.
		expect(forked.session.extensionRunner.getUIContext().getEditorText()).toContain(forkPrompt);
		const forkUserTexts = forked.session.sessionManager
			.buildSessionContext()
			.messages.filter((m) => m.role === "user")
			.map(getMessageText);
		expect(forkUserTexts.some((t) => t.includes("base question"))).toBe(true);
		expect(forkUserTexts.some((t) => t.includes(forkPrompt))).toBe(false);

		// Original listed runtime is still alive and reused when switching back.
		s.openRow("Clone Base");
		await s.ready(1);
		expect(s.host.foregroundSessionId).toBe(originalSessionId);
		expect(s.created).toHaveLength(4);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("paints panel input on the next tick without clearing the screen or repainting on mouse motion", async () => {
	const s = await startHost();
	try {
		s.device.writes = [];
		s.send(toggle);
		await new Promise<void>((resolve) => process.nextTick(resolve));
		expect(plain(s.device.writes)).toContain("Kasane");

		s.device.writes = [];
		s.send("/", "a", "b");
		await new Promise<void>((resolve) => process.nextTick(resolve));
		expect(plain(s.device.writes)).toContain("ab");
		expect(s.device.writes.join("")).not.toContain("\x1b[2J");
		expect(s.device.writes.filter((chunk) => chunk.includes("\x1b[?2026h"))).toHaveLength(1);

		s.device.writes = [];
		s.send("\x1b[<35;12;8M");
		await new Promise<void>((resolve) => process.nextTick(resolve));
		expect(s.device.writes).toEqual([]);
	} finally {
		await s.cleanup();
	}
});

it("reuses unchanged Markdown across switches while painting new replies, widths and colors", async () => {
	const widths: number[] = [];
	const s = await startHost({
		storage: "disk",
		extensionFactories: [
			(pi) => {
				pi.registerMarkdownTransformer((markdown, context) => {
					if (markdown === "cached question") widths.push(context.availableWidth);
					return markdown;
				});
			},
		],
		prepare: async ({ cwd, sessionDir }) => {
			const store = new ManifestStore(cwd, { agentDir: cwd });
			const a = writeSeedSession(cwd, sessionDir, "cached question");
			const b = writeSeedSession(cwd, sessionDir, "other question");
			await store.add({ sessionFile: a.getSessionFile()!, title: "Alpha" });
			await store.add({ sessionFile: b.getSessionFile()!, title: "Beta" });
		},
	});
	try {
		s.openRow("Alpha");
		await s.ready(1);
		await loadAllHighlightLanguages();
		await s.settle();
		expect(widths.length).toBeGreaterThan(0);
		const originalWidth = widths.at(-1)!;
		widths.length = 0;

		// Starting Beta also initializes the shared theme. It must not discard Alpha's rendered history.
		s.openRow("Beta");
		await s.ready(2);
		const alpha = s.created[1];
		alpha.setResponses([fauxAssistantMessage("completed in background")]);
		await alpha.session.prompt("background prompt");
		s.device.writes = [];
		s.openRow("Alpha");
		expect(plain(s.device.writes)).toContain("cached question");
		expect(plain(s.device.writes)).toContain("completed in background");
		expect(widths).toEqual([]);

		s.openRow("Beta");
		s.openRow("Alpha");
		expect(widths).toEqual([]);

		s.openRow("Beta");
		s.device.columns = 58;
		s.device.resize?.();
		s.openRow("Alpha");
		expect(widths).toHaveLength(1);
		expect(widths[0]).toBeLessThan(originalWidth);

		s.openRow("Beta");
		expect(setTheme(theme.appearance === "dark" ? "light" : "dark").success).toBe(true);
		s.device.writes = [];
		s.openRow("Alpha");
		expect(widths).toHaveLength(2);
		expect(s.device.writes.join("")).toContain(theme.getBgAnsi("userMessageBg"));
		s.openRow("Beta");
		s.openRow("Alpha");
		expect(widths).toHaveLength(2);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("P0-02: restores the scrolled transcript and insertion point of a manifest session after switching and resize", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "scroll a");
			const b = writeSeedSession(cwd, sessionDir, "scroll b");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a.getSessionFile()!, title: "Scroll Alpha" });
			await store.add({ sessionFile: b.getSessionFile()!, title: "Scroll Beta" });
		},
	});
	try {
		s.openRow("Scroll Alpha");
		await s.ready(1);
		const a = s.created[1];
		a.setResponses([fauxAssistantMessage(Array.from({ length: 48 }, (_, i) => `ROW-${i}-END`).join("\n\n"))]);
		await a.session.prompt("long answer");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("ROW-47-END"));
		s.device.writes = [];
		s.send(paste("草稿"), "\x1b[D", "\x1b[1;5H");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("ROW-0-END"));

		s.openRow("Scroll Beta");
		await s.ready(2);
		s.device.columns = 58;
		s.device.resize?.();
		s.device.writes = [];
		s.openRow("Scroll Alpha");
		await s.ready(1);
		expect(plain(s.device.writes)).toContain("ROW-0-END");
		expect(plain(s.device.writes)).not.toContain("ROW-47-END");
		s.send("中");
		expect(a.session.extensionRunner.getUIContext().getEditorText()).toBe("草中稿");
	} finally {
		await s.cleanup();
	}
}, 20000);

it("/resume blocks deleting open sessions, allows deleting unstarted files and flags manifest entries unavailable until M removes them", async () => {
	const baseTime = Date.now() - 120_000;
	let openFile = "";
	let unstartedFile = "";
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			// older => second in recent-first list, index 1
			const openEntry = writeSeedSession(cwd, sessionDir, "open running file", undefined, baseTime);
			openFile = openEntry.getSessionFile()!;
			// newer => first in recent-first list, index 0
			const unstarted = writeSeedSession(cwd, sessionDir, "unstarted listed file", undefined, baseTime + 60_000);
			unstartedFile = unstarted.getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: unstartedFile, title: "Deletable Entry" });
			await store.add({ sessionFile: openFile, title: "Started Entry" });
		},
	});
	try {
		// Start the second entry (Started Entry) so its file belongs to a live runtime.
		s.openRow("Started Entry");
		await s.ready(1);

		s.send(paste("/resume"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("unstarted listed file"));
		await s.settle();
		expect(plain(s.device.writes)).toContain("open running file");

		// First press Tab -> must stay in current scope (no All).
		s.device.writes = [];
		s.send(tab);
		await s.settle();
		expect(plain(s.device.writes)).not.toContain("Resume Session (All)");

		// Index 1 is the open session (older modified). Navigate down to it and try Ctrl+D.
		s.send(down);
		await s.settle();
		s.device.writes = [];
		s.send("\x04");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("open in Kasane"));
		expect(existsSync(openFile)).toBe(true);

		// Move up to index 0 (unstarted manifest entry) and delete its file via /resume.
		s.send("\x1b[A");
		await s.settle();
		s.device.writes = [];
		s.send("\x04");
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("Delete session?"));
		s.send(enter);
		await vi.waitFor(() => expect(existsSync(unstartedFile)).toBe(false), { timeout: 5000 });
		await s.settle();
		s.send(esc); // close /resume selector back to current session
		await s.settle();

		s.device.writes = [];
		s.send(toggle);
		await vi.waitFor(() => expect(s.rowByTitle("Deletable Entry")?.status.unavailable).toBe(true), {
			timeout: 5000,
		});
		expect(s.host.rows()).toHaveLength(2); // not silently dropped from manifest
		expect(label(s.rowByTitle("Deletable Entry")!.status)).toBe("unavailable");

		// Remove unavailable entry with M; session list leaves only Started Entry.
		s.selectRow("Deletable Entry");
		s.send("m");
		await vi.waitFor(() => expect(s.host.rows()).toHaveLength(1));
		expect(s.host.rows()[0].title).toBe("Started Entry");
		expect(existsSync(openFile)).toBe(true);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("quits via native /quit or Ctrl+D, confirming once when any session is busy or has drafts and removing /kasane subcommands", async () => {
	const within = <T>(p: Promise<T>, label: string) =>
		Promise.race([
			p,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`quit stage timed out: ${label}`)), 8000)),
		]);
	// Part 1: clean quit via Ctrl+D on empty editor without confirmation; removed subcommands warn instead.
	const clean = await startHost({ storage: "disk" });
	try {
		clean.device.writes = [];
		clean.send(paste("/kasane quit"), enter);
		await vi.waitFor(() => expect(plain(clean.device.writes)).toContain("Usage: /kasane"));
		clean.device.writes = [];
		clean.send(paste("/kasane new foo"), enter);
		await vi.waitFor(() => expect(plain(clean.device.writes)).toContain("Usage: /kasane"));
		expect(clean.created).toHaveLength(1);

		clean.device.writes = [];
		clean.send("\x04");
		await within(clean.run, "part1 ctrl+d");
		expect(plain(clean.device.writes)).not.toContain("Quit Pi?");
	} finally {
		await clean.cleanup();
	}

	// Part 2: draft in a background manifest entry triggers confirmation once; Esc cancels; y accepts.
	const draftHost = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const m = writeSeedSession(cwd, sessionDir, "draft task seed");
			const m2 = writeSeedSession(cwd, sessionDir, "clean entry seed");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: m.getSessionFile()!, title: "Draft Task" });
			await store.add({ sessionFile: m2.getSessionFile()!, title: "Clean Entry" });
		},
	});
	try {
		draftHost.openRow("Draft Task");
		await draftHost.ready(1);
		draftHost.send(paste("unsent draft"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		draftHost.openRow("Clean Entry");
		await draftHost.ready(2);

		draftHost.device.writes = [];
		draftHost.send(paste("/quit"), enter);
		await vi.waitFor(() => expect(plain(draftHost.device.writes)).toContain("Quit Pi?"));
		draftHost.send(esc);
		await draftHost.settle();
		expect(draftHost.created[1].session.extensionRunner.getUIContext().getEditorText()).toBe("unsent draft");

		draftHost.device.writes = [];
		draftHost.send(paste("/quit"), enter);
		await vi.waitFor(() => expect(plain(draftHost.device.writes)).toContain("Quit Pi?"));
		draftHost.send("y");
		await within(draftHost.run, "part2 y confirm");
	} finally {
		await draftHost.cleanup();
	}

	// Part 3: busy background manifest session triggers confirmation on Ctrl+D; y disposes everything.
	const busyHost = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const m = writeSeedSession(cwd, sessionDir, "busy on quit");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: m.getSessionFile()!, title: "Busy Task" });
		},
	});
	const busyGate = Promise.withResolvers<void>();
	try {
		busyHost.openRow("Busy Task");
		await busyHost.ready(1);
		busyHost.created[1].setResponses([
			async (_, opts) => {
				if (!opts?.signal?.aborted)
					await Promise.race([
						busyGate.promise,
						new Promise<void>((resolve) =>
							opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
						),
					]);
				return fauxAssistantMessage("done", { stopReason: opts?.signal?.aborted ? "aborted" : "stop" });
			},
		]);
		busyHost.send(paste("keep busy"), enter);
		await vi.waitFor(() => expect(busyHost.rowByTitle("Busy Task")?.status.runOpen).toBe(true));
		busyHost.send(paste("/new"), enter);
		await busyHost.ready(2);
		busyHost.device.writes = [];
		busyHost.send("\x04");
		await vi.waitFor(() => expect(plain(busyHost.device.writes)).toContain("Quit Pi?"));
		busyHost.send("y");
		await within(busyHost.run, "part3 y confirm");
		expect(busyHost.device.stops).toBe(1);
		expect(process.listenerCount("SIGTERM")).toBe(busyHost.before);
	} finally {
		busyGate.resolve();
		await busyHost.cleanup();
	}
}, 30000);

it("blocks deleting and reopening a manifest session whose runtime is still closing", async () => {
	let closingFile = "";
	const baseTime = Date.now() - 120_000;
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const keep = writeSeedSession(cwd, sessionDir, "keep a prompt", undefined, baseTime);
			const closing = writeSeedSession(cwd, sessionDir, "closing b unique prompt", undefined, baseTime + 60_000);
			closingFile = closing.getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: keep.getSessionFile()!, title: "Keep A" });
			await store.add({ sessionFile: closingFile, title: "Closing B" });
		},
	});
	try {
		s.openRow("Closing B");
		await s.ready(1);
		s.openRow("Keep A");
		await s.ready(2);

		// Slow down the first abort during closing so the closing state window is observable.
		vi.spyOn(s.created[1].session, "abort").mockImplementationOnce(async () => {
			await new Promise((resolve) => setTimeout(resolve, 700));
		});

		s.selectRow("Closing B");
		s.send("m"); // remove background entry; runtime enters closing and is disposed asynchronously
		await vi.waitFor(() => expect(s.rowByTitle("Closing B")).toBeUndefined());
		s.send(esc);

		// /resume must refuse to delete the file while its closing runtime still owns it.
		s.device.writes = [];
		s.send(paste("/resume"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("closing b unique prompt"));
		await s.settle();
		s.device.writes = [];
		s.send("\x04"); // first item is Closing B (newest)
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("open in Kasane"));
		expect(existsSync(closingFile)).toBe(true);

		// Selecting it in /resume must not open a second runtime for the closing file either.
		const countBefore = s.created.length;
		s.send(enter);
		await s.settle();
		expect(s.created).toHaveLength(countBefore);
		expect(s.host.foregroundSessionId).toBe(s.created[2].session.sessionId);
		s.send(esc);
	} finally {
		await s.cleanup();
	}
}, 20000);

it("continues a timed-out quit automatically when late cleanup finishes", async () => {
	const s = await startHost({ storage: "disk", closeTimeoutMs: 80 });
	try {
		vi.spyOn(s.created[0].session, "abort").mockImplementationOnce(async () => {
			await new Promise((resolve) => setTimeout(resolve, 350));
		});
		let exited = false;
		void s.run.then(() => {
			exited = true;
		});

		await s.host.quit();
		expect(exited).toBe(false);

		// Without any further key press, late disposal completion finishes the quit.
		await vi.waitFor(() => expect(exited).toBe(true), { timeout: 3000, interval: 20 });
	} finally {
		await s.cleanup();
	}
}, 15000);

it("waits for a pending manifest change before completing a normal quit", async () => {
	const s = await startHost({
		storage: "disk",
		closeTimeoutMs: 60,
		prepare: async ({ cwd, sessionDir }) => {
			const file = writeSeedSession(cwd, sessionDir, "save before quit").getSessionFile()!;
			await new ManifestStore(cwd, { agentDir: cwd }).add({ sessionFile: file, title: "Before" });
		},
	});
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const originalRename = ManifestStore.prototype.rename;
	const rename = vi.spyOn(ManifestStore.prototype, "rename").mockImplementationOnce(async function (
		this: ManifestStore,
		file,
		title,
	) {
		entered.resolve();
		await release.promise;
		return originalRename.call(this, file, title);
	});
	try {
		s.selectRow("Before");
		s.send("r");
		for (let i = 0; i < "Before".length; i++) s.send("\x1b[3~");
		s.send(paste("After"), enter);
		await entered.promise;

		await s.host.quit();
		expect(s.device.stops).toBe(0);
		release.resolve();
		await s.run;
		expect((await new ManifestStore(s.cwd, { agentDir: s.cwd }).load()).map((entry) => entry.title)).toEqual([
			"After",
		]);
	} finally {
		release.resolve();
		await s.cleanup();
		rename.mockRestore();
	}
}, 15000);

it("allows retrying quit with Ctrl+D and forcing quit with Ctrl+C after a cleanup timeout", async () => {
	const s = await startHost({ storage: "disk", closeTimeoutMs: 60 });
	try {
		vi.spyOn(s.created[0].session, "abort").mockImplementation(() => new Promise<void>(() => {}));
		let exited = false;
		void s.run.then(() => {
			exited = true;
		});

		await s.host.quit();
		await s.settle();
		expect(exited).toBe(false);

		// Ctrl+D starts another quit attempt; while it is running Ctrl+C forces exit.
		s.device.writes = [];
		s.send("\x04");
		await s.settle();
		s.send("\x03");
		await vi.waitFor(() => expect(exited).toBe(true), { timeout: 2000, interval: 10 });
	} finally {
		await s.cleanup();
	}
}, 15000);

it("clears the read-only tool filter when removing the current listed session with M", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const file = writeSeedSession(cwd, sessionDir, "removable readonly").getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: file, title: "RO Remove" });
		},
	});
	try {
		s.openRow("RO Remove");
		await s.ready(1);
		const live = s.created[1];

		s.selectRow("RO Remove");
		s.send("w");
		expect(live.session.getActiveToolNames()).not.toContain("write");

		s.send("m");
		await vi.waitFor(() => expect(s.host.rows()).toHaveLength(0));
		expect(s.host.foregroundSessionId).toBe(live.session.sessionId);
		expect(live.session.getActiveToolNames()).toContain("write");
		expect(live.session.getActiveToolNames()).toContain("bash");
	} finally {
		await s.cleanup();
	}
}, 15000);

it("rejects ! commands before user_bash extensions can run them in a read-only session", async () => {
	const userBashCalls: string[] = [];
	const s = await startHost({
		storage: "disk",
		extensionFactories: [
			(pi) => {
				pi.on("user_bash", async (event) => {
					userBashCalls.push(event.command);
					return { result: { output: "handled by extension", exitCode: 0, cancelled: false, truncated: false } };
				});
			},
		],
		prepare: async ({ cwd, sessionDir }) => {
			const file = writeSeedSession(cwd, sessionDir, "bash readonly").getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: file, title: "Bash RO" });
		},
	});
	try {
		s.openRow("Bash RO");
		await s.ready(1);
		const live = s.created[1];

		s.selectRow("Bash RO");
		s.send("w");
		expect(live.session.getActiveToolNames()).not.toContain("bash");
		s.send(esc);

		s.device.writes = [];
		s.send(paste("!echo blocked-by-readonly"), enter);
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("does not allow the shell"));
		expect(userBashCalls).toEqual([]);
		expect(live.session.isBashRunning).toBe(false);

		// Turning read-only off releases the command path and lets the extension handle it normally.
		s.selectRow("Bash RO");
		s.send("w");
		s.send(esc);
		s.device.writes = [];
		s.send(paste("!echo allowed-by-extension"), enter);
		await vi.waitFor(() => expect(userBashCalls).toEqual(["echo allowed-by-extension"]));
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("handled by extension"));
	} finally {
		await s.cleanup();
	}
}, 20000);

it("re-checks read-only inside the shell lock so toggling read-only while queued blocks the command", async () => {
	let extensionStarted = false;
	const s = await startHost({
		storage: "disk",
		extensionFactories: [
			(pi) => {
				pi.on("user_bash", async () => {
					extensionStarted = true;
					return { result: { output: "should-not-run", exitCode: 0, cancelled: false, truncated: false } };
				});
			},
		],
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "queue holder").getSessionFile()!;
			const b = writeSeedSession(cwd, sessionDir, "queued readonly target").getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a, title: "Queue Holder" });
			await store.add({ sessionFile: b, title: "Queue Target" });
		},
	});
	try {
		s.openRow("Queue Holder");
		await s.ready(1);
		s.openRow("Queue Target");
		await s.ready(2);

		const acquired = Promise.withResolvers<void>();
		const releaseShell = Promise.withResolvers<void>();
		const holding = s.created[1].session.withShellLock(async () => {
			acquired.resolve();
			await releaseShell.promise;
		});
		await acquired.promise;

		// Session B (writable at submit time) queues on the shell lock.
		s.device.writes = [];
		s.send(paste("!echo queued-before-readonly"), enter);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(extensionStarted).toBe(false);

		// Toggle read-only on session B while it is still queued on the shell lock.
		s.selectRow("Queue Target");
		s.send("w");
		expect(s.created[2].session.getActiveToolNames()).not.toContain("bash");
		s.send(esc);

		releaseShell.resolve();
		await holding;
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("does not allow the shell"));
		expect(extensionStarted).toBe(false);
	} finally {
		await s.cleanup();
	}
}, 20000);

it.each([
	{ mode: "local fallback", customOperations: false },
	{ mode: "extension operations", customOperations: true },
])(
	"cancels a pending user_bash handoff to $mode",
	async ({ customOperations }) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = await startHost({
			extensionFactories: [
				(pi) => {
					pi.on("user_bash", async () => {
						started.resolve();
						await release.promise;
						if (customOperations) return { operations: { exec: async () => ({ exitCode: 0 }) } };
					});
				},
			],
		});
		const executeBash = vi.spyOn(s.created[0].session, "executeBash").mockResolvedValue({
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
		});
		try {
			s.send(paste("!echo queued"), enter);
			await started.promise;
			s.send(esc);
			release.resolve();
			await vi.waitFor(() => expect(s.host.foregroundStatus?.lastResult).toBe("aborted"));
			expect(executeBash).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await s.cleanup();
			executeBash.mockRestore();
		}
	},
	15000,
);

it("does not reject host.run when a pending /new startup times out during quit and disposes late arrivals", async () => {
	const startupGate = Promise.withResolvers<void>();
	const s = await startHost({
		storage: "disk",
		closeTimeoutMs: 60,
		beforeCreateHarness: async (index) => {
			if (index === 1) await startupGate.promise;
		},
	});
	try {
		s.send(paste("/new"), enter);
		await s.settle();
		expect(s.created).toHaveLength(1); // /new is still creating its runtime in factory

		let runError: unknown;
		void s.run.catch((error: unknown) => {
			runError = error;
		});
		let exited = false;
		void s.run.then(() => {
			exited = true;
		});

		await s.host.quit();
		// Foreground tab was closed and removed, so there is no active tab to show warnings in.
		expect(exited).toBe(false);
		expect(runError).toBeUndefined();

		// When /new finally finishes creating, its runtime must be disposed and the quit must finish on its own.
		startupGate.resolve();
		await vi.waitFor(() => expect(exited).toBe(true), { timeout: 5000, interval: 20 });
		expect(runError).toBeUndefined();
		expect(s.created).toHaveLength(2);
	} finally {
		startupGate.resolve();
		await s.cleanup();
	}
}, 15000);

it("never auto-retries a rejected dispose and keeps the event loop free for Ctrl+C force-quit", async () => {
	const s = await startHost({ storage: "disk", closeTimeoutMs: 60 });
	let disposeCalls = 0;
	try {
		vi.spyOn(s.created[0].session, "dispose").mockImplementation(() => {
			disposeCalls++;
			throw new Error("teardown failed immediately");
		});
		let exited = false;
		void s.run.then(() => {
			exited = true;
		});

		await s.host.quit();
		expect(disposeCalls).toBe(1);

		// If rejected disposals were auto-retried on a microtask chain, this timer could starve or spin thousands of retries.
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(disposeCalls).toBe(1);
		expect(exited).toBe(false);

		// User still gets a way out from the keyboard.
		s.send("\x03");
		await vi.waitFor(() => expect(exited).toBe(true), { timeout: 2000, interval: 10 });
	} finally {
		vi.restoreAllMocks();
		await s.cleanup();
	}
}, 15000);

it("holds the project shell lock while a user_bash extension executes and returns its own result", async () => {
	let extensionStarted = false;
	const s = await startHost({
		storage: "disk",
		extensionFactories: [
			(pi) => {
				pi.on("user_bash", async () => {
					extensionStarted = true;
					return { result: { output: "ext-shell-done-marker", exitCode: 0, cancelled: false, truncated: false } };
				});
			},
		],
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "holder a").getSessionFile()!;
			const b = writeSeedSession(cwd, sessionDir, "ext shell b").getSessionFile()!;
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a, title: "Holder A" });
			await store.add({ sessionFile: b, title: "Ext Shell B" });
		},
	});
	try {
		s.openRow("Holder A");
		await s.ready(1);
		s.openRow("Ext Shell B");
		await s.ready(2);

		// Session A holds the shared project shell lock.
		const acquired = Promise.withResolvers<void>();
		const releaseShell = Promise.withResolvers<void>();
		const holding = s.created[1].session.withShellLock(async () => {
			acquired.resolve();
			await releaseShell.promise;
		});
		await acquired.promise;

		// Session B runs !command which is fully handled by the extension returning result.
		s.device.writes = [];
		s.send(paste("!echo from-extension"), enter);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(extensionStarted).toBe(false); // must queue on the shell lock instead of running concurrently

		releaseShell.resolve();
		await holding;
		await vi.waitFor(() => expect(extensionStarted).toBe(true));
		await vi.waitFor(() => expect(plain(s.device.writes)).toContain("ext-shell-done-marker"));
	} finally {
		await s.cleanup();
	}
}, 20000);

it("switches repeatedly across started manifest entries with one terminal owner and no leaked listeners or timers", async () => {
	const listeners = () =>
		["SIGTERM", "SIGHUP", "exit", "uncaughtException"].map((event) => process.listenerCount(event));
	const preStartBaseline = listeners();
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const store = new ManifestStore(cwd, { agentDir: cwd });
			for (const title of ["Cycle One", "Cycle Two", "Cycle Three"]) {
				const m = writeSeedSession(cwd, sessionDir, `seed ${title}`);
				await store.add({ sessionFile: m.getSessionFile()!, title });
			}
		},
	});
	const intervals = vi.spyOn(globalThis, "setInterval");
	const cleared = vi.spyOn(globalThis, "clearInterval");
	let steadyBaseline: number[] = [];
	try {
		s.openRow("Cycle One");
		await s.ready(1);
		s.openRow("Cycle Two");
		await s.ready(2);
		s.openRow("Cycle Three");
		await s.ready(3);
		await s.settle();
		steadyBaseline = listeners();
		const activeTitle = () => s.activeRow()?.title;
		for (let i = 0; i < 60; i++) {
			s.send(toggle, down, enter);
		}
		expect(s.host.rows().filter((r) => r.active)).toHaveLength(1);
		expect(activeTitle()).toBeDefined();
		expect(listeners()).toEqual(steadyBaseline);
		expect(s.device.starts).toBe(1);
		expect(s.created).toHaveLength(4); // 3 started runtimes + initial temp (disposed); no extra runtimes per switch
		const stopped = new Set(cleared.mock.calls.map(([timer]) => timer));
		for (const timer of intervals.mock.results) {
			if (timer.type === "return") expect(stopped.has(timer.value)).toBe(true);
		}
	} finally {
		await s.cleanup();
	}
	await vi.waitFor(() => expect(listeners()).toEqual(preStartBaseline));
}, 30000);

it("P0-05/06: rolls back a failed open frame without losing manifest entries or breaking foreground", async () => {
	const s = await startHost({
		storage: "disk",
		prepare: async ({ cwd, sessionDir }) => {
			const a = writeSeedSession(cwd, sessionDir, "stable first");
			const b = writeSeedSession(cwd, sessionDir, "fails mount");
			const store = new ManifestStore(cwd, { agentDir: cwd });
			await store.add({ sessionFile: a.getSessionFile()!, title: "Stable Entry" });
			await store.add({ sessionFile: b.getSessionFile()!, title: "Flaky Entry" });
		},
	});
	try {
		s.openRow("Stable Entry");
		await s.ready(1);
		const first = s.created[1];
		const original = s.device.write.bind(s.device);
		let failed = false;
		vi.spyOn(s.device, "write").mockImplementation((data) => {
			if (!failed && data.includes("\x1b[?1049h")) {
				failed = true;
				throw Error("injected mount failure");
			}
			original(data);
		});
		s.openRow("Flaky Entry");
		await vi.waitFor(() => {
			expect(failed).toBe(true);
			expect(s.host.foregroundSessionId).toBe(first.session.sessionId);
		});
		expect(
			s.host
				.rows()
				.map((r) => r.title)
				.sort(),
		).toEqual(["Flaky Entry", "Stable Entry"]);
		expect(s.host.rows().every((r) => r.status.phase !== "opening")).toBe(true);
	} finally {
		await s.cleanup();
	}
}, 20000);
