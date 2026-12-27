import { expect, it } from "vitest";
import { TerminalGate } from "../../src/modes/interactive/kasane/terminal-gate.ts";
import { FakeTerminal } from "./fake-terminal.ts";

const noop = () => {};

class RecordingTerminal extends FakeTerminal {
	titles: string[] = [];
	override setTitle(title: string) {
		this.titles.push(title);
	}
}

it("routes input and output to the owner and rolls back a failed handoff", () => {
	const device = new RecordingTerminal();
	const gate = new TerminalGate(device, (data) => data === "\x1b");
	gate.start();
	const a = gate.createView();
	const b = gate.createView();
	const received: string[] = [];
	a.input = (data) => received.push(`a:${data}`);
	b.input = (data) => received.push(`b:${data}`);

	gate.handoff(a, noop, noop, noop);
	device.input?.("x");
	// The route consumes one key before the owner sees it.
	device.input?.("\x1b");
	a.write("kept");
	b.write("dropped");
	expect(received).toEqual(["a:x"]);
	expect(device.writes).toEqual(["kept"]);

	expect(() =>
		gate.handoff(
			b,
			noop,
			() => {
				throw new Error("mount failed");
			},
			noop,
		),
	).toThrow("mount failed");
	device.input?.("y");
	b.write("still dropped");
	expect(received).toEqual(["a:x", "a:y"]);
	expect(device.writes).toEqual(["kept"]);
});

it("suspends the gate for an external editor and refuses other handoffs until it returns", async () => {
	const device = new RecordingTerminal();
	const gate = new TerminalGate(device, () => false);
	gate.start();
	const view = gate.createView();
	view.setTitle("Session A");
	gate.handoff(view, noop, noop, noop);
	const other = gate.createView();

	await gate.edit(view, async () => {
		expect(device.stops).toBe(1);
		expect(() => gate.handoff(other, noop, noop, noop)).toThrow("Close the external editor first");
		view.write("hidden");
		expect(device.writes).toEqual([]);
	});

	expect(device.starts).toBe(2);
	expect(device.titles.at(-1)).toBe("Session A");
	await expect(gate.edit(other, async () => {})).rejects.toThrow("The terminal is not available");
});
