import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CreateAgentSessionRuntimeFactory } from "../../src/core/agent-session-runtime.ts";
import { createAgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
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
	vi.unstubAllEnvs();
});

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

		captured.stopRun?.();
		await running;
	} finally {
		for (const child of children) await child.dispose().catch(() => {});
		env.restore();
	}
}, 40_000);

it("injects CLI --api-key before model scope resolution for --models without --provider", async () => {
	const env = setupKasaneCliEnv();
	try {
		const running = main(
			[
				"--offline",
				"--model",
				"openai/gpt-4.1-mini",
				"--models",
				"openai/gpt-4.1-mini",
				"--api-key",
				"sk-cli-scope-secret",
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

		// Without pre-injection, resolveModelScope() filters by getAvailable() and drops OpenAI models (no auth yet).
		const first = captured.firstRuntime as Awaited<ReturnType<typeof createAgentSessionRuntime>>;
		expect(first.session.scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`)).toEqual([
			"openai/gpt-4.1-mini",
		]);
		expect((await first.services.modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("sk-cli-scope-secret");

		captured.stopRun?.();
		await running;
	} finally {
		env.restore();
	}
}, 40_000);
