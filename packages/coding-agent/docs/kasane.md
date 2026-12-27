# Kasane for Pi 1.5.2

Kasane is a single-window, single-process task session manager. You pick conversations you expect to use again into a persistent per-project list and name them. Opening a listed item loads its runtime on demand; switching to another item keeps the previous listed runtime running in the background. Manager titles are independent of Pi's `sessionName` and are never written to session files.

Kasane runs inside Pi. Use a trusted project and trusted extensions.

## Start

Build the workspace first, then start with PowerShell:

```powershell
$env:PI_KASANE = "1"
node .\packages\coding-agent\dist\bundle\cli.js
```

If your local launcher sets this flag, simply run `pi` from a project folder. Set `PI_KASANE=0` or pass `--tui-mode regular` to use native single-session mode. Non-interactive usage and startup benchmarks keep their original behavior.

Use F6 or `/kasane` to open the panel, even while a response is streaming. Conflicting bindings take precedence. Configure `app.kasane.toggle` (or other `app.kasane.*` actions) in Pi's keybindings file.

## List, runtimes and temporary sessions

- **List (on disk)**: `<agentDir>/kasane/<project-key>.json`, where `project-key` is the first 16 hex characters of the sha256 of the canonical project root. The file holds `{ "root", "entries" }`, each entry storing `sessionFile`, `sessionId`, `title` (manager name), `addedAt`, and optional reserved `cwd` / `worktree` fields. `root` is verified on load.
- Use one Kasane window per project to manage the list. Separate processes can overwrite each other's list changes when they save. The conversation history files remain available in `/resume`.
- Only sessions already written to disk and containing user or assistant messages can be added. Duplicate additions (same canonical `sessionFile`) are rejected.
- Entries whose file is missing, has no valid header, or has a different header id show as `unavailable` and remain in the list until you remove them with `M`/`Delete`. They are never silently deleted.
- Malformed records show a warning in the panel. They stay in the JSON file for repair while the well-formed entries remain usable. If the entire manifest cannot be read, move the file named in the warning aside as a backup, reopen the panel, and add sessions again with `A`.
- **Runtimes (in memory)**: created when you open a listed item with Enter, or when the command-line session's file is already listed (then that item corresponds to the startup session). Started runtimes keep running in the background when you switch away.
- A session opening in the background is discarded if you make a newer foreground selection before it finishes loading. You can open its history or list entry again after cleanup completes.
- **Temporary sessions** (the command-line session when its file is not listed, `/new` sessions, non-listed `/resume` picks, and a current item after `M` removes it from the list) are ordinary unmanaged sessions. They are not added to the list and are not shown as panel rows. Only the foreground session is kept as a temporary runtime: opening `/new`, picking a non-listed session in `/resume`, or switching to a listed item replaces/disposes the previous temporary runtime. Listed runtimes are never interrupted by that switch. Esc closes the panel back to the current foreground session.
- Drafts, unread flags, manual read-only flags and lock state stay in memory only.

## Panel keys

| Key | Action |
| --- | --- |
| Up, Down, Enter | Select and open/switch to a listed item. Unstarted items load and start; started items switch foreground. Esc returns to the editor. |
| / | Filter by manager title. Enter ends text input. |
| A | Add an existing session: opens a project-only session picker (sessions with conversation only, `All` scope disabled), then prompts for a manager title. Pressing Enter with an empty input uses the suggested placeholder title. Adding does not start the runtime. |
| R | Rename the manager title only. Does not touch `sessionName` or the session file. |
| W | Toggle manual read-only mode for that item (`R` marker). Default is off. On: only built-in `read`, `find`, `grep`, `ls` tools are allowed and direct `!` shell is blocked (checked before `user_bash` extensions can run it). Off: normal tools, still subject to file/shell locks. Can be toggled before starting an item. |
| X | Interrupt like native Esc: clears the session's queued messages and restores them into that session's editor, aborts the current turn or shell, and keeps the item in the list. |
| M, Delete | Remove from the list (interrupting first if running). Non-current item: its runtime is destroyed. Current item: you stay in that session as an ordinary unmanaged session with its read-only filter cleared (if it was read-only). The session file is never deleted, so it remains visible in `/resume` (and deletable there once it is no longer open). |
| Esc | Close the panel and return to the current session. |

Rows show manager title, status, model, whether current (`*` marker), manual read-only (`R` marker) and unread result (`+` marker, shown when not read-only).

Status labels: `not started`, `starting`, `idle`, `running`, `waiting`, `retrying`, `compacting`, `file lock: <path>`, `shell lock`, `failed`, `aborted`, `new result`, and `unavailable` for invalid entries.

## `/new`, `/resume`, fork/clone/import and quitting

- `/new` starts a native-style ordinary temporary session (or via `/new` in the manager it opens a fresh temporary runtime). Once it has messages on disk, add it with `A`. The panel does not create sessions directly.
- `/resume` keeps Pi's native selector and its delete (`Ctrl+D`) and rename (`Ctrl+R`) actions, but in Kasane mode:
  - Only sessions of this project are shown (`Current Folder` only; `All` scope cannot be toggled on).
  - Selecting a session never interrupts listed sessions running in the background. If the selected file is already listed, Kasane starts/activates that listed item; otherwise it opens as a foreground temporary session, replacing the previous temporary session. It is never added to the list automatically.
  - `Ctrl+R` edits `sessionName` (including for listed sessions); the manager title in the panel stays unchanged.
  - `Ctrl+D` cannot delete a session whose runtime is currently open or still closing in Kasane (including runtimes removed from the list with `M` whose cleanup has not finished), and `Ctrl+R` / selecting such a closing file waits until it closes instead of writing to or reopening the file concurrently. Unstarted listed files can be deleted; their entries then show as `unavailable` until removed with `M`.
- `/clone` and `/fork` work without replacing or interrupting the current session and **never add the result to the list automatically**:
  - `/clone` clones the current branch into a new session file and opens it as a foreground temporary session. If the current session is a listed entry, its runtime stays alive in the background (and the clone's manager title starts empty, independent of the original manager title).
  - `/fork` opens the native user-message selector. Choosing a message branches before that message into a new session, opens it as a foreground temporary session, and prefills its text in the editor.
  - To manage a clone or fork, add it later with `A`. `/import` and extension `newSession`/`fork`/`switchSession` calls that replace the active session remain rejected.
- Quit Pi with native `/quit` or `Ctrl+D` in an empty editor. If any session has a running turn or unsent draft, Kasane asks for confirmation once (`Y` to confirm, Esc to cancel); otherwise Pi quits immediately. Signal-triggered shutdown quits without prompting. `/kasane new` and `/kasane quit` have been removed.
  - If runtime cleanup (or a still-running `/new`/`/resume` startup) takes more than 10 seconds during quit, Kasane warns and re-enables exit keys instead of trapping input. If the slow work finishes afterwards (late `/new`/`/resume` runtimes are disposed without attaching), quitting continues and finishes automatically. You can also press `Ctrl+D` to retry quitting immediately, or `Ctrl+C` (after a timeout) to force-quit without waiting for stuck cleanup. Cleanup attempts that fail immediately are never retried automatically in a loop. Once quitting finishes (normally or forced), the CLI exits with `process.exit(0)` like native interactive shutdown so leftover extension timers or child processes cannot keep the process alive.
  - Normal quit also waits for pending session list changes to reach disk.
- A `--api-key` given on startup is kept in memory and applied to every later Kasane runtime (`/new`, `/resume`, `/clone`, `/fork`) for that provider. It is applied before auth filters the model scope. If `--models` or the configured scope matches multiple providers, use an explicit `--model` to identify which provider should receive the key.

## File and shell locks

Kasane does not use a global single writer. Every session keeps its `write`, `edit`, `bash` and `powershell` tools by default and coordinates through a single-process in-memory lock table shared by all sessions in the window (behind a `LockBackend` interface so a cross-process `.lock`-file backend can be added later):

- `write` and `edit` acquire a per-file lock before executing and release it after execution finishes or fails. Lock keys are normalized absolute paths (`realpath` on the nearest existing ancestor, lowercased on Windows). Waiting is FIFO, abortable via the turn's abort signal (Esc or `X`), and times out after 60 seconds by default; timeout errors are returned to the model as tool errors. While waiting, the item's status shows `file lock: <path>`.
- Multi-file lock callers acquire locks in sorted, deduplicated normalized-path order to avoid AB-BA deadlocks. Never hold a shell lock while acquiring file locks or vice versa.
- `bash` and `powershell` tools (and direct `!` shell execution through `executeBash`) acquire a project-level shell lock: only one shell runs per project at a time. Other shell calls queue FIFO, are abortable and have a timeout, with status `shell lock`.
  - `!` commands also hold the project shell lock while `user_bash` extensions run, so an extension that executes the command itself and returns a complete `result` runs under the same lock and cannot overlap another session's shell. If the extension instead returns `operations`, the outer lock is released first and `executeBash` re-acquires it for execution (no re-entrant locking). An extension that explicitly calls `session.executeBash()` inside its `user_bash` handler queues on the same lock (60s timeout or Esc to cancel). Read-only mode is checked both before queuing and again inside the lock before `user_bash` runs; handler errors or invalid results stay fail-closed and never fall back to local execution (#9068).
- Lock waiting never blocks input or rendering of other sessions. Temporary foreground sessions also take part in file and shell locks.

Use `/resume` Ctrl+D on closed history entries to delete session files; Pi tries `trash` first and permanently deletes when `trash` is unavailable. Pi saves conversations in its usual history directory. Kasane does not copy credentials, change session formats or replay requests.

## Development

Run `npm --prefix packages/coding-agent run build` after changes to the agent in an already built checkout. From `packages/coding-agent` run:

```
node ../../node_modules/vitest/dist/cli.js --run test/kasane test/keybindings.test.ts test/extensions-runner.test.ts test/session-selector-path-delete.test.ts
```

Set `PI_KASANE_LONG_TEST=1` to hold the read tool for 30 seconds in the overlap test. Run `npm run check` from the repository root.
