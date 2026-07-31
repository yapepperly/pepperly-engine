// Cloudflare R2 (and AWS S3) storage via the S3-compatible API. This is the
// scale path: any worker replica writes here, objects are served from a public
// bucket / CDN domain with cheap (R2: zero) egress. Flip STORAGE_DRIVER=r2 and
// fill the S3_* env to switch — no code change elsewhere.
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import type { Storage } from './index.js';

const contentType = (key: string): string =>
  key.endsWith('.json')
    ? 'application/json'
    : key.endsWith('.mp4')
      ? 'video/mp4'
      : 'application/octet-stream';

export function makeS3Storage(driver: string): Storage {
  const s = config.storage.s3;
  const client = new S3Client({
    region: s.region,
    // R2 needs an explicit endpoint; AWS S3 derives it from region when blank.
    endpoint: s.endpoint || undefined,
    credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
    forcePathStyle: driver === 'r2',
  });
  return {
    driver,
    async put(key: string, srcPath: string) {
      await client.send(
        new PutObjectCommand({
          Bucket: s.bucket,
          Key: key,
          Body: fs.createReadStream(srcPath),
          ContentType: contentType(key),
        }),
      );
      const base = (s.publicBaseUrl || '').replace(/\/$/, '');
      return `${base}/${key}`;
    },
    // Pull a stored object back to a local path / read as text (for re-edits).
    async fetch(key: string, destPath: string) {
      const r = await client.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }));
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      // In Node the SDK's Body is always a Readable stream (the browser
      // ReadableStream/Blob arms of the union never occur here).
      await pipeline(r.Body as Readable, fs.createWriteStream(destPath));
    },
    async getText(key: string) {
      const r = await client.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }));
      const body = r.Body;
      if (!body) throw new Error(`s3 getText: empty body for ${key}`);
      return body.transformToString();
    },
    async exists(key: string) {
      try {
        await client.send(new GetObjectCommand({ Bucket: s.bucket, Key: key }));
        return true;
      } catch {
        return false;
      }
    },
  };
}
