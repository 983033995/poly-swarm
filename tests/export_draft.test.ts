import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('draft handoff restores only selected changes while preserving the seat index', t => {
  const root = mkdtempSync(join(tmpdir(), 'poly-draft-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seat = join(root, 'seat');
  const target = join(root, 'target');
  const patch = join(root, 'draft.patch');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  git(root, 'init', seat);
  writeFileSync(join(seat, 'tracked'), 'before');
  git(seat, 'add', '--', 'tracked');
  git(seat, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
  const base = git(seat, 'rev-parse', 'HEAD').trim();
  git(root, 'clone', '--no-local', seat, target);
  writeFileSync(join(seat, 'tracked'), 'after');
  git(seat, 'add', '--', 'tracked');
  writeFileSync(join(seat, 'new file'), Buffer.from([0, 255, 13]));
  writeFileSync(join(seat, 'omit'), 'omit');
  symlinkSync('../target', join(seat, 'link'));
  const index = readFileSync(join(seat, '.git/index'));
  const run = (sha: string, ...files: string[]) => execFileSync(process.execPath,
    [resolve('scripts/export-draft.mjs'), seat, sha, patch, ...files], { stdio: 'pipe' });
  assert.throws(() => run('0'.repeat(40), 'tracked'));
  for (const bad of ['../target/tracked', 'link/tracked', '.git/index', '.', 'missing']) assert.throws(() => run(base, bad));
  run(base, 'tracked', 'new file');
  assert.throws(() => run(base, 'tracked'));
  assert.deepEqual(readFileSync(join(seat, '.git/index')), index);
  git(target, 'apply', patch);
  assert.equal(git(target, 'status', '--porcelain'), ' M tracked\n?? "new file"\n');
  for (const file of ['tracked', 'new file']) assert.deepEqual(readFileSync(join(target, file)), readFileSync(join(seat, file)));
});
