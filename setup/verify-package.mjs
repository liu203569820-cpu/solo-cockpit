import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const manifest = JSON.parse(readFileSync(resolve(root, 'SOURCE_MANIFEST.json'), 'utf8'));
if (manifest.algorithm !== 'SHA-256' || !Array.isArray(manifest.files)) throw new Error('Invalid source manifest');
const seen = new Set();
for (const file of manifest.files) {
  const path = resolve(root, file.path);
  const tail = relative(root, path);
  if (isAbsolute(tail) || tail === '..' || tail.startsWith(`..${sep}`) || seen.has(file.path.toLowerCase())) throw new Error(`Unsafe/duplicate manifest path: ${file.path}`);
  seen.add(file.path.toLowerCase());
  const canonical = realpathSync(path);
  const canonicalTail = relative(root, canonical);
  if (isAbsolute(canonicalTail) || canonicalTail === '..' || canonicalTail.startsWith(`..${sep}`)) throw new Error(`Path escapes package: ${file.path}`);
  const bytes = readFileSync(path);
  if (!statSync(path).isFile() || bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`Source integrity mismatch: ${file.path}`);
}
console.log(JSON.stringify({ ok: true, root, files: seen.size, algorithm: manifest.algorithm, note: 'Manifest integrity verifies this snapshot, not publisher identity.' }, null, 2));
