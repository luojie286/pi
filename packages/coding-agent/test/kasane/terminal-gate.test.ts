import { isKittyProtocolActive, setKittyProtocolActive, TuiAltScreen } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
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
	gate.handoff(a, noop, () => a.start((data) => received.push(`a:${data}`), noop), noop);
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

it("still runs the route callback when the owner view input has been cleared by stop()", () => {
	const device = new RecordingTerminal();
	const routed: string[] = [];
	const gate = new TerminalGate(device, (data) => {
		routed.push(data);
		return true;
	});
	gate.start();
	const view = gate.createView();
	gate.handoff(view, noop, () => view.start(() => {}, noop), noop);
	// Simulate InteractiveMode.stop() clearing TerminalView.input during shutdown.
	view.stop();
	device.input?.("\x03");
	expect(routed).toEqual(["\x03"]);
});

it("suspends the gate for an external editor and refuses other handoffs until it returns", async () => {
	const device = new RecordingTerminal();
	const gate = new TerminalGate(device, () => false);
	gate.start();
	const view = gate.createView();
	view.setTitle("Session A");
	gate.handoff(view, noop, () => view.start(noop, noop), noop);
	const other = gate.createView();

	view.stop();
	await gate.edit(view, async () => {
		expect(device.stops).toBe(1);
		expect(() => gate.handoff(other, noop, noop, noop)).toThrow("Close the external editor first");
		view.write("hidden");
		expect(device.writes).toEqual([]);
	});

	expect(device.starts).toBe(1);
	view.start(noop, noop);
	expect(device.starts).toBe(2);
	expect(device.titles.at(-1)).toBe("Session A");
	await expect(gate.edit(other, async () => {})).rejects.toThrow("The terminal is not available");
});

it("enables Alt+V on the active screen at startup, after a switch and on return", () => {
	// Model Windows Terminal: entering the alternate screen starts with legacy
	// input. Negotiating on the main screen would leave Esc+v unrecognized.
	class ScreenTerminal extends FakeTerminal {
		fullscreen = false;
		enhanced = false;
		override write(data: string) {
			if (data.includes("\x1b[?1049h")) {
				this.fullscreen = true;
				this.enhanced = false;
			}
			if (data.includes("\x1b[?1049l")) {
				expect(this.enhanced).toBe(false);
				this.fullscreen = false;
			}
		}
		override start(input: (data: string) => void, resize: () => void) {
			super.start(input, resize);
			this.kittyProtocolActive = true;
			setKittyProtocolActive(true);
			this.setScreenKeyboardMode(true);
		}
		setScreenKeyboardMode(enabled: boolean) {
			expect(this.fullscreen).toBe(true);
			this.enhanced = enabled;
		}
	}
	const previous = isKittyProtocolActive();
	const device = new ScreenTerminal();
	const gate = new TerminalGate(device, () => false);
	const keys = new KeybindingsManager({ "app.clipboard.pasteImage": "alt+v" });
	const pasted: string[] = [];
	const views = [gate.createView(), gate.createView()];
	const screens = views.map((view) => new TuiAltScreen(view));
	for (const [index, screen] of screens.entries()) {
		screen.addInputListener((data) => {
			if (keys.matches(data, "app.clipboard.pasteImage")) pasted.push(String(index));
			return undefined;
		});
	}
	let active: TuiAltScreen | undefined;
	try {
		gate.start();
		for (const id of [0, 1, 0]) {
			gate.handoff(
				views[id],
				() => active?.stop({ preserveScreen: true }),
				() => screens[id].start(),
				noop,
			);
			active = screens[id];
			device.input?.(device.enhanced ? "\x1b[118;3u" : "\x1bv");
		}
		expect(pasted).toEqual(["0", "1", "0"]);
		expect(device.starts).toBe(1);
	} finally {
		active?.stop({ preserveScreen: true });
		gate.stop();
		setKittyProtocolActive(previous);
	}
});
