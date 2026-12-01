# Desktop environment customizer

## Ownership

`node scripts/desktop-env/customize.mjs` starts the customizer in a macOS
terminal. It lists the `OPENCHAMBER_` variables the source reads and sets them
for the desktop app. Use the arrow keys or `j` and `k` to pick a variable. The
selected row shows a source path, line number, and code snippet.

- `/` searches variable names by case-insensitive substring. Press `Enter`
  to jump to a match, then `n` or `p` for the next or previous match.
  Search wraps around the list. `Ctrl-U` clears the search field.
- `Enter` or `c` shows 20 lines of the source file around that line. Scroll with the
  arrow keys, `j` and `k`, or Page Up and Page Down. `Esc`, `Enter` or `c` closes it.
- `l` and `e` set or update a `launchctl` value or a zsh export. `L` and `E`
  remove the respective value. Use `Ctrl-U` to replace an existing value
  and `Esc` to cancel the prompt.
- `x` stages a shared exclusion in `skip.txt`. Pick the section it belongs to
  with a number. Save adds the name to that section in sorted order. Press `x`
  again before saving to undo it. Review the diff before committing the file.
- `i` toggles a personal ignore. Ignored rows move to the bottom of the list
  so you can restore them. `r` resets a variable: it removes the saved values
  and the personal ignore.
- Row colors show saved values: blue for `launchctl`, yellow for an export,
  green for both, and gray for an ignored variable. A bold row changed in this
  session and is not saved yet.
- `s`, `:wq`, `wq`, and `ZZ` save. `q` and `Esc` discard pending changes.

## Invariants

- `personal.json` sits next to the script and is ignored by Git. The tool
  creates it on first launch. Saved entries stay visible even if the source
  scan no longer finds them or the shared list now excludes them.
- The shell action asks zsh where it reads `.zprofile` and manages a marked
  block there. Removal uses the same file even after you switch shells. If
  you move your zsh config, remove the saved exports before adding them again.
  `launchctl` applies to new processes in the current macOS login session.
  Save again after login to reapply those values, or use a shell export for
  persistence. Quit and reopen OpenChamber after saving. If both methods set
  the same variable, OpenChamber uses the value it received at launch.
- Save applies everything or nothing. A failure restores what was already
  applied, and a file another program changed meanwhile is left as that
  program wrote it.
- The config belongs to the checkout. The macOS environment and zsh profile
  belong to your user account. Avoid managing the same name from two
  checkouts.

## Decisions

### Discovery uses source references

The scan covers source and build configuration and skips dependency trees,
generated directories, local environment files, and this tool's own files.
`skip.txt` keeps known credentials, test controls, and internal names out of
the picker. A source reference alone cannot tell if a variable is supported
by the packaged desktop app. The selected line gives you a place to check.

### The tool owns a section of the profile

Scoped edits preserve exports and other shell code outside the marked block.
The profile and `launchctl` operations live in `macEnvironment` so a future
platform can use its own startup files and environment commands.

### The screen is drawn with terminal escapes

The editor needs single-key actions and a list that stays on screen, which
the `@clack/prompts` menus other scripts use do not offer. It draws with ANSI
escapes and reads keys through `node:readline`, so it needs no dependency.

## Verification

`customize.test.mjs` covers config parsing, export quoting and save rollback
with temporary files, and leaves your login environment alone. `bun run test`
includes it. Run it on its own whenever you change the customizer:

```bash
node --test scripts/desktop-env/customize.test.mjs
```

The export quoting test needs `zsh` and skips without it.
