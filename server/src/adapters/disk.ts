import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { BlobStore } from './interfaces';
export class DiskBlobStore implements BlobStore {
  constructor(private root: string) {}
  async put(bytes: Uint8Array, extension: string) { await mkdir(this.root, {recursive:true}); const name = createHash('sha256').update(bytes).digest('hex') + '.' + extension; await writeFile(join(this.root, name), bytes); return name; }
  async get(name: string) { if (!/^[a-f0-9]{64}\.(webp|png|jpg)$/.test(name)) return undefined; try { return await readFile(join(this.root, name)); } catch { return undefined; } }
  async delete(name: string) { if (/^[a-f0-9]{64}\.(webp|png|jpg)$/.test(name)) await unlink(join(this.root, name)); }
}
