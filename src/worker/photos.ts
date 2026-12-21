import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../shared/crypto.js';
import type { PhotoRef } from '../shared/protocol.js';
import type { CloudClient } from './cloud-client.js';

/** Downloads vehicle photos from the cloud once and refuses any whose bytes do not match the job's hash (blueprint V06). */
export class PhotoCache {
  private readonly memory = new Map<string, Buffer>();

  constructor(
    private readonly dir: string,
    private readonly client: Pick<CloudClient, 'photo'>,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  async get(ref: PhotoRef): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(ref.sha256)) throw new Error('bad photo hash in job');
    const cached = this.memory.get(ref.sha256);
    if (cached) return cached;
    const file = path.join(this.dir, ref.sha256);
    let bytes = existsSync(file) ? readFileSync(file) : await this.client.photo(ref.photo_id);
    if (sha256Hex(bytes) !== ref.sha256) {
      bytes = await this.client.photo(ref.photo_id);
      if (sha256Hex(bytes) !== ref.sha256) throw new Error(`photo ${ref.photo_id} does not match its hash`);
    }
    writeFileSync(file, bytes);
    this.memory.set(ref.sha256, bytes);
    return bytes;
  }
}
