import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

export class FakeTerminal implements Terminal {
	columns = 90;
	rows = 25;
	kittyProtocolActive = false;
	writes: string[] = [];
	starts = 0;
	stops = 0;
	input?: (data: string) => void;
	resize?: () => void;
	start(input: (data: string) => void, resize: () => void) {
		this.starts++;
		this.input = input;
		this.resize = resize;
	}
	stop() {
		this.stops++;
		this.input = undefined;
		this.resize = undefined;
	}
	async drainInput() {}
	write(data: string) {
		this.writes.push(data);
	}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle(_title: string) {}
	setProgress(_active: boolean) {}
	setProgramStatus(_status: ProgramStatus) {}
}
