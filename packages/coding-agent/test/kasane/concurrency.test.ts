import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { TerminalGate } from "../../src/modes/interactive/kasane/terminal-gate.ts";
import { createHarness, getAssistantTexts } from "../suite/harness.ts";
import { FakeTerminal } from "./fake-terminal.ts";

// The wall-clock acceptance run keeps the read open for at least 30 s.
// The fast suite uses only the barrier, with identical ordering assertions.
const readDuration = process.env.PI_KASANE_LONG_TEST === "1" ? 30000 : 0;

it(
	"P0-01: B finishes between A1 and A2 while A waits inside a read tool",
	async () => {
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const a = await createHarness({
			provider: "kasane-a",
			tools: [
				{
					name: "read",
					label: "read",
					description: "controlled read",
					parameters: Type.Object({}),
					async execute() {
						reading.resolve();
						const start = performance.now();
						await release.promise;
						const remaining = readDuration - (performance.now() - start);
						if (remaining > 0) await new Promise<void>((done) => setTimeout(done, remaining));
						return { content: [{ type: "text", text: "done" }], details: {} };
					},
				},
			],
		});
		const b = await createHarness({ provider: "kasane-b", tools: [] });
		a.setResponses([
			fauxAssistantMessage([{ type: "text", text: "A1" }, fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("A2"),
		]);
		b.setResponses([fauxAssistantMessage("B1")]);
		const first = a.session.prompt("A");
		try {
			await Promise.race([reading.promise, first]);
			const started = performance.now();
			expect(getAssistantTexts(a)).toEqual(["A1"]);
			await b.session.prompt("B");
			const bTime = performance.now() - started;
			expect(getAssistantTexts(b)).toEqual(["B1"]);
			expect(a.eventsOfType("agent_settled")).toHaveLength(0);
			release.resolve();
			await first;
			if (readDuration) console.log("Kasane overlap (ms)", { bTime, aTime: performance.now() - started });
			expect(getAssistantTexts(a)).toEqual(["A1", "A2"]);
			expect(b.faux.state.callCount).toBe(1);
		} finally {
			release.resolve();
			await first.finally(() => {
				a.cleanup();
				b.cleanup();
			});
		}
	},
	10000 + readDuration,
);

it("routes 100 switches and paste to one owner and rolls back a failed frame", () => {
	const device = new FakeTerminal();
	const keys = new KeybindingsManager();
	const gate = new TerminalGate(device, (data) => {
		if (!keys.matches(data, "app.kasane.toggle")) return false;
		switchView(1 - active);
		return true;
	});
	const views = [gate.createView(), gate.createView()];
	const drafts = ["", ""];
	let active = 0;
	const start = (id: number) =>
		views[id].start(
			(data) => {
				drafts[id] += data;
			},
			() => views[id].write("resize"),
		);
	function switchView(id: number) {
		gate.handoff(
			views[id],
			() => views[active].stop(),
			() => start(id),
			() => start(active),
		);
		active = id;
	}
	gate.start();
	switchView(0);
	device.input?.("中文");
	for (let n = 0; n < 100; n++) {
		device.input?.("\x1b[17~");
		views[1 - active].write("leak");
		views[active].write(String(active));
		device.input?.("!");
	}
	expect(device.writes).toEqual(Array.from({ length: 100 }, (_, n) => String(1 - (n % 2))));
	expect(() =>
		gate.handoff(
			views[1],
			() => views[0].stop(),
			() => {
				throw Error("frame");
			},
			() => start(0),
		),
	).toThrow("frame");
	const paste = "\x1b[200~a\n\x1b[17~b\x1b[201~";
	device.input?.(paste);
	expect(drafts).toEqual([`中文${"!".repeat(50)}${paste}`, "!".repeat(50)]);
	expect(device.starts).toBe(1);
	gate.stop();
	expect(device.stops).toBe(1);
});
