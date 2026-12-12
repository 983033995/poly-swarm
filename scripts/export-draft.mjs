// Read-only handoff for a blocked seat. Never stage, commit or modify its index.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';

const [workspace, base, output, ...files] = process.argv.slice(2);
if (!workspace || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || !output || !files.length) {
  throw Error('Usage: node scripts/export-draft.mjs <seat-root> <full-HEAD> <new-patch-outside-seat> <relative-file> ...');
}
const cwd = realpathSync(workspace);
const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
function git(args, expected = 0) {
  const r = spawnSync('git', args, { cwd, env, maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== expected) throw Error(r.stderr.toString() || `Unexpected Git result for ${args[0]}`);
  return r.stdout;
}
function checkHead() {
  if (git(['rev-parse', '--show-prefix']).toString() !== '\n' || git(['rev-parse', 'HEAD']).toString().trim() !== base) {
    throw Error('Select the seat root at the expected HEAD');
  }
}
checkHead();
const dest = resolve(output);
if ((realpathSync(resolve(dest, '..')) + sep).startsWith(cwd + sep)) throw Error('Save the patch outside the seat');
const parts = [];
for (const file of new Set(files)) {
  const segments = file.split('/');
  if (/[\\:\x00-\x1f]/.test(file) || segments.some(s => !s || /^\.{1,2}$|^\.git$/i.test(s))) throw Error('Invalid relative file');
  let path = cwd;
  for (const segment of segments) {
    path = join(path, segment);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Symlinks are not supported');
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error('Select individual regular files');
  const before = git(['ls-tree', '-z', 'HEAD', '--', file]).toString();
  if (before && !/^100(?:644|755) blob /.test(before)) throw Error('Select individual regular files');
  if (before && !git(['ls-files', '-z', '--', file]).length && stat) throw Error('Staged deletion conflicts with a recreated file');
  const options = ['diff', '--binary', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z', '--', file]);
  const patch = untracked.length ? git([...options, '--no-index', '--', '/dev/null', file], 1)
    : git([...options, 'HEAD', '--', file]);
  if (!patch.length) throw Error(`No exportable changes for ${file}`);
  parts.push(patch);
}
checkHead();
const patch = Buffer.concat(parts);
writeFileSync(dest, patch, { flag: 'wx', mode: 0o600 });
process.stdout.write(JSON.stringify({ base, files: parts.length, sha256: createHash('sha256').update(patch).digest('hex') }) + '\n');
