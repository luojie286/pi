import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { readOnly, WritePolicy } from "../../src/modes/interactive/kasane/write-policy.ts";
import { createHarness, getToolResult } from "../suite/harness.ts";

it("P0-08: a restricted loadout survives reload and refuses tools and direct shell", async () => {
	const h = await createHarness({
		initialActiveToolNames: ["read", "find", "write", "edit", "bash", "powershell", "ls", "grep"],
	});
	try {
		const file = join(h.tempDir, "sentinel.txt");
		writeFileSync(file, "unchanged");
		const session = h.session;
		session.setToolFilter(readOnly);
		expect(session.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);
		expect(readOnly("read", false)).toBe(false);
		expect(readOnly("unknown", true)).toBe(false);
		session.setActiveToolsByName(["read", "write", "bash"]);
		await session.reload({ preserveApiProviders: true });
		expect(session.getCallableToolNames()).toEqual(["read"]);
		await expect(session.executeBash("echo blocked")).rejects.toThrow("read-only");
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: file, content: "changed" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("attempt write");
		expect(getToolResult(h, "write").isError).toBe(true);
		expect(h.faux.state.callCount).toBe(2);
		expect(readFileSync(file, "utf8")).toBe("unchanged");
	} finally {
		h.cleanup();
	}
});

it("restores the writer tools when an extension edits its selection on session_start", async () => {
	const h = await createHarness({
		initialActiveToolNames: ["read", "edit", "write", "bash"],
		extensionFactories: [
			(pi) => {
				pi.on("session_start", () => {
					// Like pi-subagents and pi-web-access, only change one part
					// of the selection, leaving the other tools alone.
					pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "edit"));
				});
			},
		],
	});
	try {
		h.session.setToolFilter(readOnly);
		await h.session.bindExtensions({});
		expect(h.session.getActiveToolNames()).toEqual(["read"]);
		expect(h.session.getCallableToolNames()).toEqual(["read"]);
		h.session.setToolFilter(undefined);
		expect(h.session.getActiveToolNames().sort()).toEqual(["bash", "read", "write"]);
	} finally {
		h.cleanup();
	}
});

it("P0-09: reject a busy writer, revoke before grant and respect native exclusions", async () => {
	const a = await createHarness({ provider: "policy-a" });
	const b = await createHarness({ provider: "policy-b", excludedToolNames: ["edit"] });
	let busy = true;
	const owner = { session: a.session, busy: () => busy };
	const target = { session: b.session, busy: () => false };
	const policy = new WritePolicy();
	try {
		policy.join(owner, true);
		policy.join(target, false);
		expect(() => policy.transfer(target)).toThrow("idle");
		expect(a.session.getActiveToolNames()).toContain("write");
		expect(b.session.getActiveToolNames()).not.toContain("write");
		busy = false;
		policy.transfer(target);
		expect(a.session.getActiveToolNames()).not.toContain("write");
		expect(b.session.getActiveToolNames()).toContain("write");
		expect(b.session.getActiveToolNames()).not.toContain("edit");
		policy.leave(target);
		expect(policy.owner).toBeUndefined();
	} finally {
		a.cleanup();
		b.cleanup();
	}
});
