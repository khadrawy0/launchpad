import AdmZip from 'adm-zip';
import { UserError } from './errors.js';

const SKIP = new Set(['node_modules', '.git', '__MACOSX', '.idea', '.vscode']);

export function readZip(buffer, { maxFiles = 2000, maxBytes = 100 * 1024 * 1024 } = {}) {
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw new UserError('That file is not a valid zip.');
  }

  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  let declared = 0;
  for (const e of entries) declared += e.header.size;
  if (declared > maxBytes) throw new UserError('The zip is too large after unpacking (limit 100 MB).');

  let files = [];
  for (const e of entries) {
    const path = e.entryName.replace(/\\/g, '/');
    const parts = path.split('/');
    if (path.startsWith('/') || parts.includes('..')) throw new UserError('The zip contains unsafe file paths.');
    if (parts.some((p) => SKIP.has(p)) || parts.at(-1) === '.DS_Store') continue;
    files.push({ path, data: e.getData() });
    if (files.length > maxFiles) throw new UserError(`Too many files (limit ${maxFiles}).`);
  }
  if (files.length === 0) throw new UserError('The zip is empty.');

  // If everything sits inside one top-level folder, move it up one level.
  const roots = new Set(files.map((f) => f.path.split('/')[0]));
  if (roots.size === 1 && files.every((f) => f.path.includes('/'))) {
    files = files.map((f) => ({ ...f, path: f.path.split('/').slice(1).join('/') }));
  }
  return files;
}
