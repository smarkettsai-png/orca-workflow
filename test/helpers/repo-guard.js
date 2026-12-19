import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function walkEntries(rootDir, currentDir, out) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (currentDir === rootDir && entry.name === '.git') {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
    const stat = fs.lstatSync(fullPath);

    if (entry.isDirectory()) {
      out.push(`dir:${relPath}`);
      walkEntries(rootDir, fullPath, out);
    } else if (entry.isSymbolicLink()) {
      out.push(`link:${relPath}:${fs.readlinkSync(fullPath)}`);
    } else {
      out.push(`file:${relPath}:${stat.size}:${stat.mtimeMs}`);
    }
  }
}

export function snapshotRepo(rootDir = REPO_ROOT) {
  const entries = [];
  walkEntries(rootDir, rootDir, entries);
  return entries;
}
