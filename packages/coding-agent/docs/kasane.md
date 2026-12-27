# Kasane for Pi 1.5.2

Kasane runs separate conversations in the same project and process. It keeps drafts and background tasks alive across switches. Use a trusted project and trusted extensions.

## Start

This fork ships Kasane inside the interactive CLI. After building the workspace, start it with PowerShell.

```powershell
$env:PI_KASANE = "1"
node .\packages\coding-agent\dist\bundle\cli.js
```

If your local launcher sets this flag, simply run `pi` from a project folder. Set `PI_KASANE=0` or pass `--tui-mode regular` to use native single-session mode. Non-interactive usage and startup benchmarks keep their original behavior.

Use F6 or `/kasane` to open the panel, even while a response is streaming. Conflicting bindings take precedence. Configure `app.kasane.toggle` in Pi's keybindings file if needed.

| Key | Action |
| --- | --- |
| N | Create an empty conversation. Also available via `/kasane new name` and `/new`. |
| Up, Down, Enter | Select and activate a session. Esc returns to the editor. |
| / | Filter by title. Enter ends text input. |
| R | Rename the selected session. |
| H | Quickly reopen a saved session from this project. |
| F | Prepare a new draft referencing a project file. Review it before sending. |
| W | Transfer write access when both sessions are idle and their queues are empty. |
| X | Confirm interruption of the selected turn and discard its queue. |
| D | Close the selected session. The current session also accepts `/quit` and Ctrl+D in an empty editor. |

Use `/resume` for Pi's native session selector. Press Ctrl+D on a closed history entry, then Enter to delete it or Esc to cancel. Pi can permanently delete files when `trash` is unavailable. Close an open session with F6 and D first. To keep Pi running, create a new session before closing the last one. Ctrl+R renames an entry. Enter opens a session in this project or switches to its existing tab.

Use `/kasane quit` to review unfinished work and quit all sessions. Pi saves conversations in its usual history directory. Drafts, unread flags and write ownership are in memory only. Unsaved empty sessions may disappear. Kasane does not copy credentials, modify session formats or replay requests.

The first session retains its native tools. Other sessions may only use already allowed built-in read, find, grep and ls tools. Write access does not override native tool exclusions. A switch or close does not grant write access. This is an execution policy inside Pi. Arbitrary extension code, independent processes and direct writes to stdout remain outside it. Extensions that rely on a process-wide singleton may require separate testing. Session replacement commands such as fork, clone and import require native mode.

## Development

Run `npm --prefix packages/coding-agent run build` after changes to the agent in an already built checkout. Run the focused suite from `packages/coding-agent` using `node ../../node_modules/vitest/dist/cli.js --run test/kasane`. Set `PI_KASANE_LONG_TEST=1` to hold the read tool for 30 seconds in the overlap test.
