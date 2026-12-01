import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const destination = resolve(root, 'public', 'legacy');
await mkdir(destination, { recursive: true });
const files = await readdir(root, { withFileTypes: true });
const allowed = new Set(['.html', '.js', '.css']);
let copied = 0;
for (const file of files) {
  if (!file.isFile() || !allowed.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase())) continue;
  await copyFile(resolve(root, file.name), resolve(destination, file.name));
  copied++;
}
console.log(`Prepared ${copied} existing workspace pages and assets for the Next.js static export.`);
