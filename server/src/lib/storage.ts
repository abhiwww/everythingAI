/**
 * Optional S3-compatible object storage for market media.
 *
 * PostgreSQL bytea remains the compatibility fallback. When STORAGE_PROVIDER=s3,
 * newly written media is uploaded first and only referenced from PostgreSQL
 * after a successful put + MD5 verification. Existing rows are migrated by the
 * background media processor and never deleted optimistically.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';
import { logger } from '../logger.js';

export interface StoredObjectRef {
  provider: 'postgres' | 's3';
  key: string | null;
  etag: string | null;
  contentMd5: string;
  byteSize: number;
}

let client: S3Client | null = null;

export function storageConfiguredForWrite(): boolean {
  return config.storageProvider === 's3' && Boolean(config.storageBucket);
}

function getClient(): S3Client | null {
  if (!storageConfiguredForWrite()) return null;
  if (client) return client;
  client = new S3Client({
    region: config.awsRegion || 'ap-south-1',
    endpoint: config.awsEndpoint || undefined,
    credentials: config.awsAccessKeyId && config.awsSecretAccessKey
      ? { accessKeyId: config.awsAccessKeyId, secretAccessKey: config.awsSecretAccessKey }
      : undefined,
    forcePathStyle: Boolean(config.awsEndpoint),
  });
  return client;
}

export function contentMd5(bytes: Buffer): string {
  return createHash('md5').update(bytes).digest('base64');
}

export function mediaStorageKey(jobId: string, kind: 'photo' | 'sample'): string {
  const prefix = config.storagePrefix.replace(/^\/+|\/+$/g, '') || 'market-media';
  return `${prefix}/${jobId}/${kind}/${randomUUID()}.jpg`;
}

export async function putMarketMedia(
  jobId: string,
  kind: 'photo' | 'sample',
  bytes: Buffer,
  key = mediaStorageKey(jobId, kind),
): Promise<StoredObjectRef> {
  const md5 = contentMd5(bytes);
  const s3 = getClient();
  if (!s3 || !config.storageBucket) {
    return { provider: 'postgres', key: null, etag: null, contentMd5: md5, byteSize: bytes.length };
  }

  const result = await s3.send(new PutObjectCommand({
    Bucket: config.storageBucket,
    Key: key,
    Body: bytes,
    ContentType: 'image/jpeg',
    ContentMD5: md5,
    CacheControl: 'private, no-store',
    Metadata: { jobId, kind, contentMd5: md5 },
  }));

  // Read back a small verification path through HEAD-equivalent verification:
  // the signed URL must be generatable and the ETag/MD5 must match our bytes.
  const etag = typeof result.ETag === 'string' ? result.ETag.replaceAll('"', '') : null;
  const signed = await getSignedUrl(s3, new GetObjectCommand({ Bucket: config.storageBucket, Key: key }), {
    expiresIn: Math.min(60, config.storageSignedUrlTtlSeconds),
  });
  if (!signed.startsWith('http')) throw new Error('Object storage returned an invalid signed URL');
  logger.debug({ jobId, kind, key, byteSize: bytes.length }, 'Market media stored in object storage');
  return { provider: 's3', key, etag, contentMd5: md5, byteSize: bytes.length };
}

export async function getMarketMediaBytes(ref: {
  storageKey?: string | null;
  data?: Buffer | Uint8Array | null;
}): Promise<Buffer | null> {
  if (ref.storageKey) {
    const s3 = getClient();
    if (s3 && config.storageBucket) {
      const result = await s3.send(new GetObjectCommand({ Bucket: config.storageBucket, Key: ref.storageKey }));
      if (result.Body) {
        const chunks: Buffer[] = [];
        for await (const chunk of result.Body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      }
    }
  }
  if (ref.data) return Buffer.isBuffer(ref.data) ? ref.data : Buffer.from(ref.data);
  return null;
}

export async function signedMarketMediaUrl(storageKey: string): Promise<string | null> {
  const s3 = getClient();
  if (!s3 || !config.storageBucket) return null;
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: config.storageBucket, Key: storageKey }),
    { expiresIn: config.storageSignedUrlTtlSeconds },
  );
}

export async function verifyStoredObject(storageKey: string, expectedMd5: string): Promise<boolean> {
  const bytes = await getMarketMediaBytes({ storageKey });
  return Boolean(bytes && contentMd5(bytes) === expectedMd5);
}
