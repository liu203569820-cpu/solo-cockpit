// Run after staging the reviewed release files. Never stages files or changes Git config.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const manifest = 'SOURCE_MANIFEST.json';
if (git('rev-parse', '--show-prefix').trim()) throw Error('Run in a checkout of the release repository.');
const entries = git('ls-files', '--stage', '-z').split('\0').filter(Boolean);
const names = new Set();
const files = [];
for (const entry of entries) {
  const match = /^(100644|100755) ([a-f0-9]+) 0\t([^\r\n]+)$/.exec(entry);
  if (!match) throw Error('Resolve conflicts and remove non-regular files from the release index first.');
  const path = match[3];
  if (names.has(path.toLowerCase())) throw Error('Case collision: ' + path);
  names.add(path.toLowerCase());
  if (path === manifest) continue;
  const file = resolve(root, path);
  if (!lstatSync(file).isFile()) throw Error('Expected a regular file: ' + path);
  const bytes = readFileSync(file);
  // Reject alternate line endings, even if Git normalizes them to the same blob.
  const blob = path.endsWith('.bat') ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n')) : bytes;
  const expected = path.endsWith('.bat') ? Buffer.from(blob.toString('utf8').replace(/\n/g, '\r\n')) : blob;
  const objectHash = createHash(match[2].length === 40 ? 'sha1' : 'sha256')
    .update('blob ' + blob.length + '\0').update(blob).digest('hex');
  if (objectHash !== match[2] || !expected.equals(bytes)) throw Error('Unstaged content or unexpected line endings: ' + path);
  files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
if (!names.has(manifest.toLowerCase()) || !names.has('setup/verify-package.mjs') || !names.has('license')) {
  throw Error('Expected a reviewed Solo Cockpit release index.');
}
const target = resolve(root, manifest);
if (!lstatSync(target).isFile()) throw Error('Expected a regular manifest.');
writeFileSync(target, JSON.stringify({ algorithm: 'SHA-256', files }, null, 2) + '\n');
console.log('Updated ' + manifest + ' for ' + files.length + ' files. Review the diff and stage the manifest separately.');
