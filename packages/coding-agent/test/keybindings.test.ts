import { describe, expect, it, vi } from "vitest";
import { KEYBINDINGS, useWindowsKeybindings } from "../src/core/keybindings.ts";

describe("Windows keybinding defaults", () => {
	it("uses Windows keybindings on native Windows", () => {
		expect(useWindowsKeybindings("win32", {})).toBe(true);
	});

	it("uses Windows keybindings in WSL without relying on Windows Terminal detection", () => {
		expect(useWindowsKeybindings("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
		expect(useWindowsKeybindings("linux", { WSL_INTEROP: "/run/WSL/123_interop" })).toBe(true);
	});

	it("does not use Windows keybindings from WT_SESSION alone", () => {
		expect(useWindowsKeybindings("linux", { WT_SESSION: "session" })).toBe(false);
	});

	it("keeps non-Windows defaults on other platforms", () => {
		expect(useWindowsKeybindings("linux", {})).toBe(false);
		expect(useWindowsKeybindings("darwin", {})).toBe(false);
	});

	it("keeps ctrl+v as a paste key on WSL", async () => {
		if (process.platform !== "linux") return;
		vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu");
		vi.resetModules();
		try {
			const { KEYBINDINGS: wslKeybindings } = await import("../src/core/keybindings.ts");
			expect(wslKeybindings["app.clipboard.pasteImage"].defaultKeys).toEqual(["alt+v", "ctrl+v"]);
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
		}
	});

	it("applies the detected defaults consistently", () => {
		const windowsKeybindings = useWindowsKeybindings();
		const nativeWindows = process.platform === "win32";

		expect(KEYBINDINGS["app.clipboard.pasteImage"].defaultKeys).toEqual(
			windowsKeybindings ? ["alt+v", "ctrl+v"] : "ctrl+v",
		);
		expect(KEYBINDINGS["tui.altScreen.search"].defaultKeys).toBe(windowsKeybindings ? "ctrl+f" : "ctrl+shift+f");
		expect(KEYBINDINGS["app.message.followUp"].defaultKeys).toBe(windowsKeybindings ? "ctrl+q" : "alt+enter");
		expect(KEYBINDINGS["app.model.cycleBackward"].defaultKeys).toBe(windowsKeybindings ? "alt+p" : "shift+ctrl+p");
		expect(KEYBINDINGS["tui.editor.undo"].defaultKeys).toBe(
			nativeWindows ? "ctrl+z" : windowsKeybindings ? "alt+z" : "ctrl+-",
		);
		expect(KEYBINDINGS["tui.altScreen.previousPrompt"].defaultKeys).toEqual(
			windowsKeybindings ? "ctrl+up" : ["ctrl+shift+up", "ctrl+up"],
		);
		expect(KEYBINDINGS["tui.altScreen.nextPrompt"].defaultKeys).toEqual(
			windowsKeybindings ? "ctrl+down" : ["ctrl+shift+down", "ctrl+down"],
		);
		expect(KEYBINDINGS["app.message.dequeue"].defaultKeys).toBe(windowsKeybindings ? "alt+q" : "alt+up");
	});
});

describe("Kasane keybinding defaults", () => {
	it("binds the panel actions to their documented keys", () => {
		expect(KEYBINDINGS["app.kasane.toggle"].defaultKeys).toBe("f6");
		expect(KEYBINDINGS["app.kasane.add"].defaultKeys).toBe("a");
		expect(KEYBINDINGS["app.kasane.rename"].defaultKeys).toBe("r");
		expect(KEYBINDINGS["app.kasane.abort"].defaultKeys).toBe("x");
		expect(KEYBINDINGS["app.kasane.remove"].defaultKeys).toBe("m");
		expect(KEYBINDINGS["app.kasane.readOnly"].defaultKeys).toBe("w");
		expect(KEYBINDINGS["app.kasane.search"].defaultKeys).toBe("/");
		expect(KEYBINDINGS["app.kasane.accept"].defaultKeys).toBe("y");
		expect(KEYBINDINGS).not.toHaveProperty("app.kasane.create");
		expect(KEYBINDINGS).not.toHaveProperty("app.kasane.close");
		expect(KEYBINDINGS).not.toHaveProperty("app.kasane.history");
		expect(KEYBINDINGS).not.toHaveProperty("app.kasane.writer");
		expect(KEYBINDINGS).not.toHaveProperty("app.kasane.document");
	});

	it("keeps the Kasane panel keys free of other default bindings", () => {
		const owners = new Map<string, string[]>();
		const kasaneKeys: string[] = [];
		for (const [action, entry] of Object.entries(KEYBINDINGS)) {
			for (const key of [entry.defaultKeys].flat()) {
				owners.set(key, [...(owners.get(key) ?? []), action]);
				if (action.startsWith("app.kasane.")) kasaneKeys.push(key);
			}
		}
		const collisions = kasaneKeys.flatMap((key) =>
			(owners.get(key) ?? [])
				.filter((action) => !action.startsWith("app.kasane."))
				.map((action) => `${key}: ${action}`),
		);
		expect(collisions).toEqual([]);
	});
});
