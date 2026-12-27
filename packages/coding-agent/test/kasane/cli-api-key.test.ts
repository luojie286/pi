import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CreateAgentSessionRuntimeFactory } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { main } from "../../src/main.ts";

const captured = vi.hoisted(() => ({
	factory: undefined as unknown,
	firstRuntime: undefined as unknown,
	stopRun: undefined as (() => void) | undefined,
}));

vi.mock("../../src/modes/interactive/kasane/host.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/modes/interactive/kasane/host.ts")>();
	class CapturingKasaneHost extends actual.KasaneHost {
		constructor(
			first: ConstructorParameters<typeof actual.KasaneHost>[0],
			factory: ConstructorParameters<typeof actual.KasaneHost>[1],
		) {
			super(first, factory);
			captured.firstRuntime = first;
			captured.factory = factory;
		}
		override async run(): Promise<void> {
			await new Promise<void>((resolve) => {
				captured.stopRun = resolve;
			});
		}
	}
	return { ...actual, KasaneHost: CapturingKasaneHost };
});

afterEach(() => {
	captured.factory = undefined;
	captured.firstRuntime = undefined;
	captured.stopRun = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function expectExitOnQuit(running: Promise<void>): Promise<void> {
	const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new Error(`process.exit(${code})`);
	}) as typeof process.exit);
	captured.stopRun?.();
	return expect(running)
		.rejects.toThrow("process.exit(0)")
		.then(() => {
			expect(exitSpy).toHaveBeenCalledWith(0);
		});
}

function setupKasaneCliEnv() {
	const root = mkdtempSync(join(tmpdir(), "kasane cli key "));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });

	const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	const originalCwd = process.cwd();
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_KASANE", "1");
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("OPENAI_API_KEY", undefined);
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
	process.chdir(projectDir);

	return {
		root,
		agentDir,
		projectDir,
		restore: () => {
			captured.stopRun?.();
			process.chdir(originalCwd);
			if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
			if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

it("propagates CLI --api-key from the initial runtime to Kasane child runtimes", async () => {
	const env = setupKasaneCliEnv();
	const children: Array<Awaited<ReturnType<typeof createAgentSessionRuntime>>> = [];
	try {
		const running = main(
			[
				"--offline",
				"--provider",
				"openai",
				"--model",
				"gpt-4.1-mini",
				"--api-key",
				"sk-cli-only-secret",
				"--no-session",
			],
			{ extensionFactories: [] },
		);
		await vi.waitFor(
			() => {
				expect(captured.factory).toBeDefined();
				expect(captured.stopRun).toBeDefined();
			},
			{ timeout: 20_000 },
		);

		const first = captured.firstRuntime as Awaited<ReturnType<typeof createAgentSessionRuntime>>;
		expect((await first.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-cli-only-secret");

		const factory = captured.factory as CreateAgentSessionRuntimeFactory;
		// Mimic /new and /resume child runtimes built by KasaneHost via createAgentSessionRuntime.
		const childNew = await createAgentSessionRuntime(factory, {
			cwd: env.projectDir,
			agentDir: env.agentDir,
			sessionManager: SessionManager.inMemory(env.projectDir),
			sessionStartEvent: { type: "session_start", reason: "new" },
		});
		children.push(childNew);
		expect((await childNew.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-cli-only-secret");

		const childResume = await createAgentSessionRuntime(factory, {
			cwd: env.projectDir,
			agentDir: env.agentDir,
			sessionManager: SessionManager.inMemory(env.projectDir),
			sessionStartEvent: { type: "session_start", reason: "resume" },
		});
		children.push(childResume);
		expect((await childResume.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-cli-only-secret");

		await expectExitOnQuit(running);
	} finally {
		for (const child of children) await child.dispose().catch(() => {});
		env.restore();
	}
}, 40_000);

it("injects CLI --api-key before model scope resolution for --models without --provider", async () => {
	const env = setupKasaneCliEnv();
	try {
		const running = main(
			["--offline", "--models", "openai/gpt-4.1-mini", "--api-key", "sk-cli-scope-secret", "--no-session"],
			{ extensionFactories: [] },
		);
		await vi.waitFor(
			() => {
				expect(captured.stopRun).toBeDefined();
			},
			{ timeout: 20_000 },
		);

		// Without pre-injection, resolveModelScope() filters by getAvailable() and drops OpenAI models (no auth yet).
		const first = captured.firstRuntime as Awaited<ReturnType<typeof createAgentSessionRuntime>>;
		expect(first.session.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)).toEqual([
			"openai/gpt-4.1-mini",
		]);
		expect((await first.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-cli-scope-secret");

		await expectExitOnQuit(running);
	} finally {
		env.restore();
	}
}, 40_000);

it("rejects an ambiguous --api-key scope even if only one of its providers is already authenticated", async () => {
	const env = setupKasaneCliEnv();
	vi.stubEnv("ANTHROPIC_API_KEY", "test-existing-key");
	const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`process.exit(${code})`);
	});
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const setApiKey = vi.spyOn(ModelRuntime.prototype, "setRuntimeApiKey");
	try {
		const running = main(
			[
				"--offline",
				"--models",
				"openai/gpt-4.1-mini,anthropic/claude-haiku-4-5",
				"--api-key",
				"test-unassigned-key",
				"--no-session",
			],
			{ extensionFactories: [] },
		);
		void running.catch(() => {});
		await vi.waitFor(() => expect(exit.mock.calls.length > 0 || captured.stopRun !== undefined).toBe(true), {
			timeout: 20_000,
		});
		expect(exit).toHaveBeenCalledWith(1);
		await expect(running).rejects.toThrow("process.exit(1)");
		expect(errors.mock.calls.flat().join("\n")).toContain("--api-key requires an explicit --model");
		expect(setApiKey).not.toHaveBeenCalled();
	} finally {
		env.restore();
	}
}, 40_000);

it("binds CLI --api-key only to the explicit --model provider, not an Anthropic-only --models list", async () => {
	const env = setupKasaneCliEnv();
	vi.stubEnv("ANTHROPIC_API_KEY", undefined);
	try {
		const running = main(
			[
				"--offline",
				"--model",
				"openai/gpt-4.1-mini",
				"--models",
				"anthropic/claude-haiku-4-5",
				"--api-key",
				"sk-openai-only-secret",
				"--no-session",
			],
			{ extensionFactories: [] },
		);
		await vi.waitFor(
			() => {
				expect(captured.stopRun).toBeDefined();
			},
			{ timeout: 20_000 },
		);

		const first = captured.firstRuntime as Awaited<ReturnType<typeof createAgentSessionRuntime>>;
		expect(first.session.model?.provider).toBe("openai");
		expect((await first.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-openai-only-secret");
		// Anthropic must NOT have the OpenAI key attached to its runtime credentials.
		expect((await first.services.modelRuntime.getAuth("anthropic"))?.auth.apiKey).toBeUndefined();

		await expectExitOnQuit(running);
	} finally {
		env.restore();
	}
}, 40_000);
