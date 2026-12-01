import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import { emptyPersonal, encodePersonal, loadPersonal, macEnvironment, profileContents, save, skipContents } from './customize.mjs';

const NAME = 'OPENCHAMBER_TEST_SETTING';
const PROFILE = Buffer.from('# User settings\nexport UNRELATED=unchanged\n');
const SKIP = Buffer.from('# Shared exclusions\n');
const hasZsh = spawnSync('zsh', ['-fc', 'true']).status === 0;

const fakeEnvironment = (profile) => {
  const values = new Map([[NAME, 'original']]);
  return {
    values,
    profile: () => profile,
    get: (name) => values.get(name) ?? null,
    set: (name, value) => (value === null ? values.delete(name) : values.set(name, value)),
  };
};

/** A temporary profile, personal.json and skip list, with `before` saved and launchctl holding `original`. */
const fixture = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = { personal: path.join(root, 'personal.json'), skip: path.join(root, 'skip.txt') };
  const profile = path.join(root, '.zprofile');
  fs.writeFileSync(profile, PROFILE);
  fs.writeFileSync(files.skip, SKIP);
  const before = { ...emptyPersonal(), launchctl: { [NAME]: 'original' } };
  const after = { ...emptyPersonal(), launchctl: { [NAME]: 'updated' }, shell: { [NAME]: 'updated' } };
  const run = (backend, from, to, additions = new Map()) => {
    const personal = Buffer.from(encodePersonal(from));
    fs.writeFileSync(files.personal, personal);
    save(backend, from, to, { personal, skip: SKIP }, additions, files);
  };
  return { files, profile, before, after, run, backend: fakeEnvironment(profile) };
};

test('malformed personal config is rejected', async (t) => {
  const empty = JSON.parse(encodePersonal(emptyPersonal()));
  const invalid = [
    { launchctl: { 'BAD; command': 'value' } },
    { launchctl: { [NAME]: 1 } },
    { shell: { [NAME]: 'first\nsecond' }, profile: '/path/.zprofile' },
    { shell: { [NAME]: 'value' }, profile: 'relative/.zprofile' },
    { ignore: [null] },
  ];
  for (const fields of invalid) {
    await t.test(JSON.stringify(fields), () => {
      assert.throws(() => loadPersonal(JSON.stringify({ ...empty, ...fields })));
    });
  }
});

test('a shared skip lands sorted in the section the user picked', () => {
  const skip = Buffer.from('# Credentials\nOPENCHAMBER_A_TOKEN\nOPENCHAMBER_C_TOKEN\n\n# Other\n');
  const additions = new Map([['OPENCHAMBER_B_TOKEN', 0], ['OPENCHAMBER_LOCAL_FLAG', 1]]);
  assert.equal(
    skipContents(skip, additions).toString(),
    '# Credentials\nOPENCHAMBER_A_TOKEN\nOPENCHAMBER_B_TOKEN\nOPENCHAMBER_C_TOKEN\n\n# Other\nOPENCHAMBER_LOCAL_FLAG\n',
  );
});

test('an export reads back as the literal value in zsh', { skip: !hasZsh && 'zsh is not installed' }, (t) => {
  const value = " it's $HOME `literal` * é ";
  const profile = profileContents(PROFILE, {}, { [NAME]: value });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-env-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync('zsh', ['-f', '-s'], {
    input: Buffer.concat([profile, Buffer.from(`printf '%s' "$${NAME}"\n`)]),
    env: { HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin' },
  });
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stdout.toString('utf8'), value);
});

test('removing exports after switching shells keeps the rest of the profile', (t) => {
  const { files, profile, run } = fixture(t);
  const tail = Buffer.from('# More user settings added after the managed block\n');
  const exports = { [NAME]: 'previous value' };
  fs.writeFileSync(profile, Buffer.concat([profileContents(PROFILE, {}, exports), tail]));
  const before = { ...emptyPersonal(), shell: exports, profile };
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/bash';
  t.after(() => {
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
  });
  run(macEnvironment, before, emptyPersonal());
  assert.deepEqual(fs.readFileSync(profile), Buffer.concat([PROFILE, tail]));
  assert.equal(fs.readFileSync(files.personal, 'utf8'), encodePersonal(emptyPersonal()));
});

test('a failed final write rolls back every change already applied', (t) => {
  const { files, profile, before, after, run, backend } = fixture(t);
  const rename = fs.renameSync;
  mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === files.personal) throw new Error('Fixture denied writing personal.json');
    return rename(source, destination);
  });
  t.after(() => mock.restoreAll());
  assert.throws(() => run(backend, before, after, new Map([['OPENCHAMBER_NEW_EXCLUSION', 0]])), /Save failed/);
  assert.deepEqual(fs.readFileSync(profile), PROFILE);
  assert.deepEqual(fs.readFileSync(files.skip), SKIP);
  assert.equal(fs.readFileSync(files.personal, 'utf8'), encodePersonal(before));
  assert.deepEqual([...backend.values], [[NAME, 'original']]);
});

test('a profile edited by another program during save is kept', (t) => {
  const { files, profile, before, after, run, backend } = fixture(t);
  const edited = Buffer.concat([PROFILE, Buffer.from('# Added while saving\n')]);
  const set = backend.set;
  backend.set = (name, value) => {
    set(name, value);
    if (value === 'updated') fs.writeFileSync(profile, edited);
  };
  assert.throws(() => run(backend, before, after), /changed on disk/);
  assert.deepEqual(fs.readFileSync(profile), edited);
  assert.equal(fs.readFileSync(files.personal, 'utf8'), encodePersonal(before));
  assert.deepEqual([...backend.values], [[NAME, 'original']]);
});
