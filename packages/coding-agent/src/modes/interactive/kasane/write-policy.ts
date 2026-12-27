import type { AgentSession } from "../../../core/agent-session.ts";

const readTools = new Set(["read", "find", "grep", "ls"]);

// Reject extensions that shadow a built-in, even if they use the same name.
export function readOnly(name: string, builtin: boolean) {
	return builtin && readTools.has(name);
}

export interface Participant {
	session: AgentSession;
	busy(): boolean;
}

export class WritePolicy {
	owner?: Participant;

	join(tab: Participant, initial: boolean) {
		if (initial && !this.owner) this.owner = tab;
		else tab.session.setToolFilter(readOnly);
	}

	transfer(target: Participant) {
		const previous = this.owner;
		if (previous === target) return;
		if (previous?.busy() || target.busy()) throw new Error("请等待双方空闲并清空队列后交接写入权");
		// No await between revocation and grant. If reconfiguring a prompt
		// fails, leave the new session restricted before restoring the old one.
		try {
			previous?.session.setToolFilter(readOnly);
			target.session.setToolFilter(undefined);
			this.owner = target;
		} catch (error) {
			target.session.setToolFilter(readOnly);
			previous?.session.setToolFilter(undefined);
			throw error;
		}
	}

	leave(tab: Participant) {
		if (this.owner === tab) this.owner = undefined;
	}
}
