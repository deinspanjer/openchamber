#!/usr/bin/env node
// Browse the OPENCHAMBER_ variables the source reads and set them for the
// desktop app on macOS, through launchctl or a managed block in the zsh
// profile. Changes are staged in the screen and applied together on save.
//
// Usage: node scripts/desktop-env/customize.mjs
// Keys, files and limits are described in DOCUMENTATION.md beside this file.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..');
const PERSONAL_FILE = path.join(TOOL_DIR, 'personal.json');
const SKIP_FILE = path.join(TOOL_DIR, 'skip.txt');
const NAME_IN_TEXT = /\bOPENCHAMBER_[A-Z][A-Z0-9_]*\b/g;
const NAME = /^OPENCHAMBER_[A-Z][A-Z0-9_]*$/;
const SOURCE_TYPES = new Set([
  '.c', '.cjs', '.cpp', '.css', '.go', '.gradle', '.h', '.html', '.java',
  '.js', '.json', '.jsonc', '.kt', '.mjs', '.mm', '.plist', '.ps1', '.py',
  '.rs', '.sh', '.swift', '.toml', '.ts', '.tsx', '.vue', '.xml', '.yaml', '.yml',
]);
const SOURCE_NAMES = new Set(['Dockerfile', 'Makefile', 'Containerfile']);
const SKIP_DIRS = new Set([
  'artifacts', 'build', 'built-in-extensions', 'data', 'dist', 'dist-ssr',
  'intellij', 'node_modules', 'release', 'test-results', 'tmp', 'vendor', 'workspaces',
]);
const HIDDEN_SOURCE_DIRS = new Set(['.agents', '.github', '.opencode', '.vscode']);
const PROFILE_START = '# >>> OpenChamber desktop env >>>';
const PROFILE_END = '# <<< OpenChamber desktop env <<<';
const COMMAND_TIMEOUT_MS = 5_000;
const CONTEXT_LINES = 20;

// --- Personal config and the shared skip list -------------------------------

export const emptyPersonal = () => ({ launchctl: {}, shell: {}, ignore: new Set(), profile: null });

const sorted = (record) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

export const encodePersonal = (personal) => `${JSON.stringify({
  ignore: [...personal.ignore].sort(),
  launchctl: sorted(personal.launchctl),
  profile: personal.profile,
  shell: sorted(personal.shell),
}, null, 2)}\n`;

const samePersonal = (a, b) => encodePersonal(a) === encodePersonal(b);

const clonePersonal = (personal) => ({
  launchctl: { ...personal.launchctl },
  shell: { ...personal.shell },
  ignore: new Set(personal.ignore),
  profile: personal.profile,
});

const personalNames = (personal) => new Set([...Object.keys(personal.launchctl), ...Object.keys(personal.shell), ...personal.ignore]);

const isRecord = (value) => value !== null && Object.prototype.toString.call(value) === '[object Object]';
const isString = (value) => Object.prototype.toString.call(value) === '[object String]';
const isValue = (value) => isString(value) && !/[\0\r\n]/.test(value);

/** Parses `personal.json`, the boundary where a hand edit can break the shape. */
export const loadPersonal = (text) => {
  const data = JSON.parse(text);
  if (!isRecord(data) || Object.keys(data).sort().join() !== 'ignore,launchctl,profile,shell') {
    throw new Error('personal.json needs launchctl, shell, ignore, and profile fields.');
  }
  for (const method of ['launchctl', 'shell']) {
    const entries = data[method];
    if (!isRecord(entries) || Object.entries(entries).some(([name, value]) => !NAME.test(name) || !isValue(value))) {
      throw new Error(`Invalid ${method} entry in personal.json.`);
    }
  }
  if (!Array.isArray(data.ignore) || data.ignore.some((name) => !isString(name) || !NAME.test(name))) {
    throw new Error('Invalid ignore entry in personal.json.');
  }
  const hasExports = Object.keys(data.shell).length > 0;
  if (hasExports && (!isString(data.profile) || data.profile.includes('\0') || !path.isAbsolute(data.profile))) {
    throw new Error('Saved shell exports need an absolute profile path in personal.json.');
  }
  if (!hasExports && data.profile !== null) {
    throw new Error('The profile must be null when personal.json has no shell exports.');
  }
  return { launchctl: { ...data.launchctl }, shell: { ...data.shell }, ignore: new Set(data.ignore), profile: data.profile };
};

export const loadSkip = (text) => {
  const names = new Set(text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')));
  if ([...names].some((name) => !NAME.test(name))) throw new Error('Use one OPENCHAMBER_ name per line in skip.txt.');
  return names;
};

/** The skip list's blank-line separated sections, each with its comment heading and names. */
export const skipSections = (text) => text.replace(/\s+$/, '').split(/\n\s*\n/).map((block) => {
  const lines = block.split('\n').map((line) => line.trim());
  const comments = lines.filter((line) => line.startsWith('#'));
  return {
    title: comments[0]?.replace(/^#\s*/, '') || 'Untitled',
    comments,
    names: lines.filter((line) => line && !line.startsWith('#')),
  };
});

/** The skip list with each addition placed in its section, which stays sorted. */
export const skipContents = (content, additions) => {
  const sections = skipSections(content.toString('utf8'));
  for (const [name, section] of additions) {
    sections[section].names.push(name);
    sections[section].names.sort();
  }
  return Buffer.from(`${sections.map(({ comments, names }) => [...comments, ...names].join('\n')).join('\n\n')}\n`);
};

// --- Source scan --------------------------------------------------------------

const compareRank = (a, b) => {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] ? 1 : -1;
  }
  return 0;
};

/** One source line per name, preferring a non-test line that reads the environment. */
export const scan = (root, excluded = TOOL_DIR) => {
  const matches = new Map();
  const visit = (folder) => {
    const entries = fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        const hidden = entry.name.startsWith('.') && !HIDDEN_SOURCE_DIRS.has(entry.name);
        if (!hidden && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('built-in-extensions.previous-') && full !== excluded) {
          visit(full);
        }
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith('.') || /\.(local\.json|tsbuildinfo)$/.test(entry.name)) continue;
      if (!SOURCE_TYPES.has(path.extname(entry.name)) && !SOURCE_NAMES.has(entry.name)) continue;
      const content = fs.readFileSync(full);
      if (!content.includes('OPENCHAMBER_') || content.includes(0)) continue;
      const relative = path.relative(root, full);
      const testFile = /\.(test|spec)\./.test(entry.name) || relative.split(path.sep).includes('fixtures');
      content.toString('utf8').split(/\r?\n/).forEach((line, index) => {
        for (const [name] of line.matchAll(NAME_IN_TEXT)) {
          const directRead = line.includes(`process.env.${name}`)
            || (line.includes('process.env[') && (line.includes(`'${name}'`) || line.includes(`"${name}"`)));
          const rank = [!testFile, directRead, line.includes('env')];
          const previous = matches.get(name);
          if (!previous || compareRank(rank, previous.rank) > 0) {
            matches.set(name, { rank, file: full, number: index + 1, location: `${relative}:${index + 1}`, line: line.trim() });
          }
        }
      });
    }
  };
  visit(root);
  return new Map([...matches].map(([name, { file, number, location, line }]) => [name, { file, number, location, line }]));
};

// --- Files --------------------------------------------------------------------

const readOptional = (file) => {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));

class FileChangedError extends Error {}

/** Replaces `file` with `content` (null deletes it), unless it no longer holds `expected`. */
const writeAtomic = (file, content, mode, expected) => {
  if (!sameBytes(readOptional(file), expected)) throw new FileChangedError(`File changed on disk: ${file}`);
  if (content === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temp = path.join(path.dirname(file), `.desktop-env-${randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode });
    fs.chmodSync(temp, mode);
    if (!sameBytes(readOptional(file), expected)) throw new FileChangedError(`File changed on disk: ${file}`);
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
};

const restoreFile = (file, previous, written, mode) => {
  if (!sameBytes(readOptional(file), previous)) writeAtomic(file, previous, mode, written);
};

// --- Managed block in the zsh profile ----------------------------------------

/** Single-quotes a value so zsh reads it back unchanged. */
const shellQuote = (value) => `'${value.replaceAll("'", `'"'"'`)}'`;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PROFILE_BLOCK = new RegExp(`^${escapeRegExp(PROFILE_START)}\\r?\\n([\\s\\S]*?)^${escapeRegExp(PROFILE_END)}(?:\\r?\\n|$)`, 'gm');

const countOf = (text, marker) => text.split(marker).length - 1;

/**
 * Returns the profile with its managed block updated from `before` to `after`.
 * Everything outside the block, and exports in it this edit does not touch, stay as they are.
 */
export const profileContents = (content, before, after) => {
  let text = content === null ? '' : content.toString('latin1');
  const blocks = [...text.matchAll(PROFILE_BLOCK)];
  if (blocks.length > 1 || countOf(text, PROFILE_START) !== blocks.length || countOf(text, PROFILE_END) !== blocks.length) {
    throw new Error('The OpenChamber block in the zsh profile has invalid markers.');
  }
  const block = blocks[0];
  const exports = new Map();
  if (block) {
    for (const raw of block[1].split('\n').slice(0, -1)) {
      const line = raw.replace(/\r$/, '');
      const match = /^export (OPENCHAMBER_[A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!match || exports.has(match[1])) {
        throw new Error('The OpenChamber block in the zsh profile contains a non-managed line.');
      }
      exports.set(match[1], match[2]);
    }
  }
  for (const name of Object.keys(before)) {
    if (!Object.hasOwn(after, name)) exports.delete(name);
  }
  for (const [name, value] of Object.entries(after)) {
    exports.set(name, Buffer.from(shellQuote(value), 'utf8').toString('latin1'));
  }
  const lines = [...exports.keys()].sort().map((name) => `export ${name}=${exports.get(name)}`);
  const updated = lines.length > 0 ? [PROFILE_START, ...lines, PROFILE_END, ''].join('\n') : '';
  if (block) {
    text = text.slice(0, block.index) + updated + text.slice(block.index + block[0].length);
  } else if (updated) {
    text += (text && !text.endsWith('\n') ? '\n' : '') + updated;
  }
  return text || content !== null ? Buffer.from(text, 'latin1') : null;
};

// --- macOS environment ----------------------------------------------------------

const run = (command, args) => {
  const result = spawnSync(command, args, { timeout: COMMAND_TIMEOUT_MS });
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`${path.basename(command)} ${args[0]} timed out.`);
  if (result.error) throw result.error;
  return result;
};

export const macEnvironment = {
  /** The `.zprofile` zsh reads, after `.zshenv` had its chance to set `ZDOTDIR`. */
  profile() {
    const shell = process.env.SHELL || '/bin/zsh';
    if (path.basename(shell) !== 'zsh') throw new Error('Shell exports require zsh. Use launchctl with other shells.');
    const result = run(shell, ['-c', 'printf \'\\000%s\\000\' "${ZDOTDIR:-$HOME}"']);
    const fields = result.stdout.toString('utf8').split('\0');
    if (result.status !== 0 || fields.length < 3 || !fields.at(-2)) throw new Error('Could not read the profile directory from zsh.');
    const directory = fields.at(-2);
    if (!path.isAbsolute(directory)) throw new Error('Zsh reported a relative profile directory. Use launchctl for this setup.');
    const profile = path.join(directory, '.zprofile');
    return fs.existsSync(profile) ? fs.realpathSync(profile) : path.join(fs.realpathSync(directory), '.zprofile');
  },
  launchctl(command, name, ...args) {
    const result = run('/bin/launchctl', [command, name, ...args]);
    if (result.status !== 0) throw new Error(`launchctl ${command} failed for ${name} (exit ${result.status}).`);
    return result.stdout;
  },
  get(name) {
    const output = this.launchctl('getenv', name);
    return output.length > 0 ? output.toString('utf8').replace(/\n$/, '') : null;
  },
  set(name, value) {
    if (value === null) this.launchctl('unsetenv', name);
    else this.launchctl('setenv', name, value);
  },
};

// --- Save -----------------------------------------------------------------------

/**
 * Applies the staged changes: launchctl values first, then the profile, the
 * shared skip list and personal.json. `additions` maps each new skip-list name
 * to the index of its section. A failure restores what was applied, and
 * a file someone else changed meanwhile is left alone.
 */
export const save = (backend, before, after, originals, additions, files = { personal: PERSONAL_FILE, skip: SKIP_FILE }) => {
  if (!sameBytes(readOptional(files.personal), originals.personal) || !sameBytes(readOptional(files.skip), originals.skip)) {
    throw new Error('personal.json or skip.txt changed on disk. Quit and reopen to reload.');
  }
  const writes = [];
  let saved = after;
  if (JSON.stringify(sorted(before.shell)) !== JSON.stringify(sorted(after.shell))) {
    let profile = before.profile;
    if (Object.entries(after.shell).some(([name, value]) => before.shell[name] !== value)) {
      const active = backend.profile();
      if (profile && profile !== active) {
        throw new Error(`Zsh profile moved. Remove saved exports from ${profile} before adding them again.`);
      }
      profile = active;
    }
    const content = readOptional(profile);
    writes.push({ file: profile, previous: content, next: profileContents(content, before.shell, after.shell) });
    saved = { ...after, profile: Object.keys(after.shell).length > 0 ? profile : null };
  }
  if (additions.size > 0) {
    writes.push({ file: files.skip, previous: originals.skip, next: skipContents(originals.skip, additions) });
  }
  if (!samePersonal(before, saved)) {
    writes.push({ file: files.personal, previous: originals.personal, next: Buffer.from(encodePersonal(saved)) });
  }

  const changes = [];
  for (const name of [...new Set([...Object.keys(before.launchctl), ...Object.keys(after.launchctl)])].sort()) {
    const current = backend.get(name);
    const next = after.launchctl[name] ?? null;
    if (current !== next) changes.push({ name, current, next });
  }
  const undo = [];
  try {
    for (const { name, current, next } of changes) {
      undo.push(() => backend.set(name, current));
      backend.set(name, next);
    }
    for (const { file, previous, next } of writes) {
      if (sameBytes(previous, next)) continue;
      const mode = previous === null ? 0o600 : fs.statSync(file).mode & 0o7777;
      try {
        writeAtomic(file, next, mode, previous);
      } catch (error) {
        if (!(error instanceof FileChangedError)) undo.push(() => restoreFile(file, previous, next, mode));
        throw error;
      }
      undo.push(() => restoreFile(file, previous, next, mode));
    }
  } catch (error) {
    let failed = 0;
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch {
        failed += 1;
      }
    }
    const detail = failed > 0 ? ` Rollback failed for ${failed} item(s).` : '';
    throw new Error(`Save failed: ${error.message.replace(/\.$/, '')}.${detail}`);
  }
};

// --- Screen ---------------------------------------------------------------------

const ESC = '\u001b[';
const printable = (text) => [...text].map((char) => (/[\p{Cc}\p{Cf}]/u.test(char) ? ' ' : char)).join('');
const fit = (text, width) => [...printable(text)].slice(0, Math.max(0, width - 1)).join('');

const labelsFor = (name, personal, found, skipped, staged) => {
  const parts = [];
  if (!found.has(name)) parts.push('missing from source');
  if (staged.has(name)) parts.push(`shared skip: ${staged.get(name)}`);
  else if (skipped.has(name)) parts.push('shared skip');
  if (personal.ignore.has(name)) parts.push('personal ignore');
  if (Object.hasOwn(personal.launchctl, name)) parts.push(`launchctl=${JSON.stringify(personal.launchctl[name])}`);
  if (Object.hasOwn(personal.shell, name)) parts.push(`shell=${JSON.stringify(personal.shell[name])}`);
  return parts.join(' | ');
};

/** Runs the editor until the user saves (resolves true) or cancels (false). */
const edit = (backend, before, originals, found) => new Promise((resolve) => {
  const { stdin, stdout } = process;
  const after = clonePersonal(before);
  const skipped = loadSkip(originals.skip.toString('utf8'));
  const sections = skipSections(originals.skip.toString('utf8'));
  const additions = new Map();
  let index = 0;
  let top = 0;
  let selected = null;
  let prefix = '';
  let note = '';
  let input = null;
  let choice = null;
  let context = null;
  let query = '';
  let names = [];
  let visible = 1;

  const listNames = () => {
    const shown = new Set([...found.keys()].filter((name) => !skipped.has(name) && !after.ignore.has(name)));
    for (const name of [...personalNames(after), ...additions.keys()]) shown.add(name);
    return [...shown].sort((a, b) => {
      const ignored = Number(after.ignore.has(a)) - Number(after.ignore.has(b));
      return ignored || (a < b ? -1 : 1);
    });
  };

  const changedThisSession = (name) => before.launchctl[name] !== after.launchctl[name]
    || before.shell[name] !== after.shell[name]
    || before.ignore.has(name) !== after.ignore.has(name)
    || additions.has(name);

  /** SGR codes for a list row: gray when ignored, else blue launchctl, yellow export, green both; bold when changed. */
  const rowStyles = (name) => {
    const styles = changedThisSession(name) ? ['1'] : [];
    const launch = Object.hasOwn(after.launchctl, name);
    const shell = Object.hasOwn(after.shell, name);
    if (after.ignore.has(name)) styles.push('90');
    else if (launch && shell) styles.push('32');
    else if (launch) styles.push('34');
    else if (shell) styles.push('33');
    return styles;
  };

  const render = () => {
    const width = stdout.columns || 80;
    const height = stdout.rows || 24;
    const staged = new Map([...additions].map(([name, section]) => [name, sections[section].title]));
    names = listNames();
    if (selected !== null && names.includes(selected)) index = names.indexOf(selected);
    index = Math.min(index, Math.max(0, names.length - 1));
    selected = names[index] ?? null;
    visible = Math.max(1, height - 9);
    top = Math.max(index - visible + 1, Math.min(Math.max(0, names.length - visible), Math.max(0, Math.min(top, index))));

    const rows = Array.from({ length: height }, () => '');
    if (context) {
      const view = Math.min(CONTEXT_LINES, height - 2);
      context.view = view;
      context.top = Math.max(0, Math.min(context.top, context.lines.length - view));
      const gutter = String(context.lines.length).length;
      rows[0] = `${ESC}1m${fit(`${context.location}  ${context.top + 1}-${Math.min(context.lines.length, context.top + view)} of ${context.lines.length}`, width)}${ESC}0m`;
      context.lines.slice(context.top, context.top + view).forEach((line, offset) => {
        const number = context.top + offset + 1;
        const text = fit(`${String(number).padStart(gutter)}  ${line}`, width);
        rows[offset + 1] = number === context.number ? `${ESC}7m${text}${ESC}0m` : text;
      });
      rows[height - 1] = fit('↑/↓ or j/k: scroll    PgUp/PgDn: page    Esc, Enter or c: close', width);
      stdout.write(`${ESC}H${rows.map((row) => `${row}${ESC}K`).join('\r\n')}`);
      return;
    }
    const dirty = !samePersonal(before, after) || additions.size > 0 ? ' | Unsaved changes' : '';
    rows[0] = `${ESC}1m${fit(`OpenChamber desktop environment | ${names.length ? index + 1 : 0}/${names.length}${dirty}`, width)}${ESC}0m`;
    names.slice(top, top + visible).forEach((name, offset) => {
      const text = fit(`${name}  ${labelsFor(name, after, found, skipped, staged)}`, width);
      const styles = [...rowStyles(name), ...(name === selected ? ['7'] : [])];
      rows[offset + 1] = styles.length > 0 ? `${ESC}${styles.join(';')}m${text}${ESC}0m` : text;
    });
    const source = selected === null ? null : found.get(selected);
    if (source) {
      rows[height - 8] = fit(source.location, width);
      rows[height - 7] = fit(source.line, width);
    } else if (selected !== null) {
      rows[height - 8] = fit(`${selected} is missing from the source scan.`, width);
    }
    if (selected !== null && Object.hasOwn(after.launchctl, selected)) rows[height - 6] = fit(`launchctl: ${JSON.stringify(after.launchctl[selected])}`, width);
    if (selected !== null && Object.hasOwn(after.shell, selected)) rows[height - 5] = fit(`shell: ${JSON.stringify(after.shell[selected])}`, width);
    if (choice) {
      const first = height - choice.options.length;
      rows[first - 1] = fit(`${choice.label}: press a number, Esc cancels`, width);
      choice.options.forEach((option, offset) => {
        rows[first + offset] = fit(`${offset + 1}  ${option}`, width);
      });
    } else if (input) {
      rows[height - 2] = fit(`${input.label}: Enter applies, Esc cancels, Ctrl-U clears`, width);
      rows[height - 1] = `${ESC}7m${fit(`> ${[...input.value].slice(-Math.max(1, width - 4)).join('')}`, width)}${ESC}0m`;
    } else {
      rows[height - 4] = fit('↑/↓ or j/k: select   /: search   n/p: next/previous   Enter/c: show context', width);
      rows[height - 3] = fit('l/L: launchctl   e/E: export   x: shared skip   i: ignore   r: reset', width);
      rows[height - 2] = fit('s / :wq / ZZ: save and quit    q / Esc: cancel and quit', width);
      rows[height - 1] = fit(note, width);
    }
    stdout.write(`${ESC}H${rows.map((row) => `${row}${ESC}K`).join('\r\n')}`);
  };

  // A signal from outside cancels. Save runs synchronously, so a signal that
  // arrives during it is handled after the save has finished or rolled back.
  const cancelOnSignal = () => finish(false);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let done = false;

  const finish = (saved) => {
    if (done) return;
    done = true;
    for (const signal of signals) process.off(signal, cancelOnSignal);
    stdin.off('keypress', onKey);
    stdout.off('resize', render);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write(`${ESC}?25h${ESC}?1049l`);
    resolve(saved);
  };

  const onInput = (text, key) => {
    if (key.name === 'escape') input = null;
    else if (key.name === 'return' || key.name === 'enter') {
      input.apply(input.value);
      input = null;
    } else if (key.name === 'backspace') input.value = [...input.value].slice(0, -1).join('');
    else if (key.ctrl && key.name === 'u') input.value = '';
    else if (text && !key.ctrl && !key.meta && !/[\p{Cc}\p{Cf}]/u.test(text)) input.value += text;
  };

  const onChoice = (text, key) => {
    const picked = Number(text) - 1;
    if (key.name === 'escape') choice = null;
    else if (Number.isInteger(picked) && picked >= 0 && picked < choice.options.length) {
      choice.apply(picked);
      choice = null;
    }
  };

  const onContext = (text, key) => {
    if (key.name === 'escape' || key.name === 'return' || key.name === 'enter' || text === 'c' || text === 'q') {
      context = null;
      return;
    }
    const scroll = { up: -1, k: -1, down: 1, j: 1, pageup: -context.view, pagedown: context.view }[key.name];
    if (scroll !== undefined && !key.shift) context.top += scroll;
  };

  const openContext = (name) => {
    const source = found.get(name);
    if (!source) {
      note = 'No source line for this name.';
      return;
    }
    let lines;
    try {
      lines = fs.readFileSync(source.file, 'utf8').split(/\r?\n/);
    } catch (error) {
      note = `Could not read ${source.location}: ${error.message}`;
      return;
    }
    if (lines.at(-1) === '') lines.pop();
    const top = Math.max(0, source.number - 1 - Math.floor(CONTEXT_LINES / 2));
    context = { location: source.location, lines, number: source.number, top, view: CONTEXT_LINES };
  };

  const findMatch = (direction, firstOffset) => {
    if (!query) {
      note = 'Press / to search the list.';
      return;
    }
    const needle = query.toLowerCase();
    for (let step = 0; step < names.length; step += 1) {
      const offset = direction * (step + firstOffset);
      const candidate = (index + offset + names.length) % names.length;
      if (names[candidate].toLowerCase().includes(needle)) {
        selected = names[candidate];
        note = `Search: ${query}`;
        return;
      }
    }
    note = `No matches for ${query}.`;
  };

  const onList = (text, key) => {
    if (text && ['w', 'Z', ':'].includes(text) && ['w', 'Z', ':', ':w'].includes(prefix + text)) {
      prefix += text;
      return;
    }
    const command = prefix + (text ?? '');
    prefix = '';
    note = '';
    if (['s', 'wq', ':wq', 'ZZ'].includes(command)) {
      try {
        save(backend, before, after, originals, additions);
        finish(true);
      } catch (error) {
        note = error.message;
      }
      return;
    }
    if (text === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
      finish(false);
      return;
    }
    if (text === '/') {
      input = {
        label: 'Search names',
        value: query,
        apply: (value) => {
          query = value.trim();
          if (query) findMatch(1, 0);
        },
      };
      return;
    }
    if (text === 'n' || text === 'p') {
      findMatch(text === 'n' ? 1 : -1, 1);
      return;
    }
    const move = { up: -1, k: -1, down: 1, j: 1, pageup: -visible, pagedown: visible }[key.name];
    if (move !== undefined && !key.shift) {
      index = Math.max(0, Math.min(names.length - 1, index + move));
      selected = names[index] ?? null;
      return;
    }
    if (selected === null) return;
    const name = selected;
    if (text === 'c' || key.name === 'return' || key.name === 'enter') openContext(name);
    else if (['l', 'e', 'L', 'E'].includes(text)) {
      const method = text.toLowerCase() === 'l' ? 'launchctl' : 'shell';
      const entries = after[method];
      if (text === text.toUpperCase()) delete entries[name];
      else if (skipped.has(name) || additions.has(name)) note = 'This name is on the shared skip list.';
      else {
        input = {
          label: `${method} value for ${name}`,
          value: entries[name] ?? '',
          apply: (value) => {
            entries[name] = value;
          },
        };
      }
    } else if (text === 'x' && !skipped.has(name)) {
      if (additions.delete(name)) note = 'Shared skip undone.';
      else {
        choice = {
          label: `Shared skip section for ${name}`,
          options: sections.map((section) => section.title),
          apply: (section) => {
            additions.set(name, section);
            note = `Shared skip staged under ${sections[section].title}.`;
          },
        };
      }
    } else if (text === 'i') {
      if (!after.ignore.delete(name)) after.ignore.add(name);
    } else if (text === 'r') {
      after.ignore.delete(name);
      delete after.launchctl[name];
      delete after.shell[name];
    }
  };

  const onKey = (text, key = {}) => {
    if (input) onInput(text, key);
    else if (context) onContext(text, key);
    else if (choice) onChoice(text, key);
    else onList(text, key);
    if (stdin.isRaw) render();
  };

  // A lone Esc waits this long for the rest of an escape sequence (500 ms by default).
  readline.emitKeypressEvents(stdin, { escapeCodeTimeout: 100 });
  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('keypress', onKey);
  stdout.on('resize', render);
  for (const signal of signals) process.on(signal, cancelOnSignal);
  stdout.write(`${ESC}?1049h${ESC}?25l${ESC}2J`);
  render();
});

const main = async () => {
  if (process.platform !== 'darwin' || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('Run this tool in an interactive macOS terminal.');
    return 1;
  }
  try {
    try {
      fs.writeFileSync(PERSONAL_FILE, encodePersonal(emptyPersonal()), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const originals = { personal: fs.readFileSync(PERSONAL_FILE), skip: fs.readFileSync(SKIP_FILE) };
    const before = loadPersonal(originals.personal.toString('utf8'));
    const found = scan(REPO_ROOT);
    const saved = await edit(macEnvironment, before, originals, found);
    console.log(saved ? 'Saved. Quit and relaunch OpenChamber to use these values.' : 'Changes discarded.');
    return 0;
  } catch (error) {
    console.error(`Desktop environment customizer: ${error.message}`);
    return 1;
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
