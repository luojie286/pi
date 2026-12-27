import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";

// Views enter the alternate screen before start() and leave it after stop().
// Keep one stdin listener across handoffs, but scope keyboard flags to each screen.
export class TerminalGate {
	private readonly device: Terminal;
	private readonly route: (data: string) => boolean;
	private owner?: TerminalView;
	private running = false;
	private deviceStarted = false;
	private external = false;

	constructor(device: Terminal, route: (data: string) => boolean) {
		this.device = device;
		this.route = route;
	}

	start() {
		if (this.running) return;
		this.running = true;
		if (this.owner?.input) this.startInput();
	}

	private startInput() {
		if (this.deviceStarted) {
			this.device.setScreenKeyboardMode?.(true);
			return;
		}
		// Negotiate on the first view's screen. Windows Terminal gives the
		// main and alternate screens independent Kitty keyboard flags.
		this.deviceStarted = true;
		this.device.start(
			(data) => {
				// Route even when the view's TUI has stopped (input is unset) so host-level
				// recovery keys such as quit retry still reach the host.
				if (this.route(data)) return;
				this.owner?.input?.(data);
			},
			() => this.owner?.resize?.(),
		);
	}

	createView() {
		const view = new TerminalView(
			this.device,
			() => this.owner === view && this.running,
			() => this.startInput(),
		);
		return view;
	}

	// Ownership is synchronous. Never await model work, a dialog, or startup
	// inside this transaction. A successful mount includes a synchronous frame.
	handoff(target: TerminalView, pause: () => void, mount: () => void, rollback: () => void) {
		if (this.external) throw new Error("Close the external editor first");
		const previous = this.owner;
		try {
			pause();
			this.owner = target;
			target.restoreStatus();
			mount();
		} catch (error) {
			this.owner = previous;
			previous?.restoreStatus();
			rollback();
			throw error;
		}
	}

	async edit<T>(view: TerminalView, run: () => Promise<T>) {
		if (this.owner !== view || this.external) throw new Error("The terminal is not available");
		this.external = true;
		this.stop();
		try {
			return await run();
		} finally {
			this.external = false;
			this.start();
			view.restoreStatus();
		}
	}

	stop() {
		if (!this.running) return;
		this.running = false;
		if (!this.deviceStarted) return;
		this.deviceStarted = false;
		this.device.stop();
	}
}

export class TerminalView implements Terminal {
	private readonly device: Terminal;
	private readonly owns: () => boolean;
	private readonly startInput: () => void;
	input?: (data: string) => void;
	resize?: () => void;
	private title = "Pi";
	private progress = false;
	private status: ProgramStatus = { state: "idle" };

	constructor(device: Terminal, owns: () => boolean, startInput: () => void) {
		this.device = device;
		this.owns = owns;
		this.startInput = startInput;
	}
	get columns() {
		return this.device.columns;
	}
	get rows() {
		return this.device.rows;
	}
	get kittyProtocolActive() {
		return this.device.kittyProtocolActive;
	}
	start(input: (data: string) => void, resize: () => void) {
		this.input = input;
		this.resize = resize;
		if (this.owns()) this.startInput();
	}
	stop() {
		if (this.owns() && this.input) this.device.setScreenKeyboardMode?.(false);
		this.input = undefined;
		this.resize = undefined;
	}
	restoreStatus() {
		if (!this.owns()) return;
		this.device.setTitle(this.title);
		this.device.setProgramStatus(this.status);
		this.device.setProgress(this.progress);
	}
	write(data: string) {
		if (this.owns()) this.device.write(data);
	}
	restoreOnExit(before: string, after: string) {
		if (this.owns()) this.device.restoreOnExit?.(before, after);
	}
	async drainInput(maxMs?: number, idleMs?: number) {
		if (this.owns()) await this.device.drainInput(maxMs, idleMs);
	}
	moveBy(lines: number) {
		if (this.owns()) this.device.moveBy(lines);
	}
	hideCursor() {
		if (this.owns()) this.device.hideCursor();
	}
	showCursor() {
		if (this.owns()) this.device.showCursor();
	}
	clearLine() {
		if (this.owns()) this.device.clearLine();
	}
	clearFromCursor() {
		if (this.owns()) this.device.clearFromCursor();
	}
	clearScreen() {
		if (this.owns()) this.device.clearScreen();
	}
	setTitle(title: string) {
		this.title = title;
		if (this.owns()) this.device.setTitle(title);
	}
	setProgress(active: boolean) {
		this.progress = active;
		if (this.owns()) this.device.setProgress(active);
	}
	setProgramStatus(status: ProgramStatus) {
		this.status = status;
		if (this.owns()) this.device.setProgramStatus(status);
	}
}
