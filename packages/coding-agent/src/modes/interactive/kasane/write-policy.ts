// Manual read-only tool filter (W in the panel). Off by default: sessions keep their
// normal write tools and coordinate through per-file and shell locks instead.
const readTools = new Set(["read", "find", "grep", "ls"]);

// Reject extensions that shadow a built-in, even if they use the same name.
export function readOnly(name: string, builtin: boolean) {
	return builtin && readTools.has(name);
}
