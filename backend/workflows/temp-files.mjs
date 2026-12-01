import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { db } from '../db.mjs';

const root = resolve(process.env.LEDGERLY_TEMP_DIR || join(tmpdir(), 'ledgerly-invoice-processing'));
const defaultTtlMinutes = Math.max(5, Math.min(24 * 60, Number(process.env.LEDGERLY_DOWNLOAD_TTL_MINUTES) || 60));
const tempBucket = process.env.TEMP_S3_BUCKET?.trim();
const tempPrefix = String(process.env.TEMP_S3_PREFIX || 'ledgerly/temporary').replace(/^\/+|\/+$/g, '');
const s3 = tempBucket ? new S3Client({region:process.env.AWS_REGION || 'eu-central-1',endpoint:process.env.TEMP_S3_ENDPOINT || undefined,forcePathStyle:process.env.TEMP_S3_FORCE_PATH_STYLE === 'true'}) : null;

function temporaryS3Key(filePath) {
  const uri = /^s3:\/\/([^/]+)\/(.+)$/.exec(String(filePath || ''));
  if (!uri || uri[1] !== tempBucket || !uri[2].startsWith(`${tempPrefix}/`) || uri[2].includes('..')) {
    throw Object.assign(new Error('Temporary document reference is invalid.'), {status:400});
  }
  return uri[2];
}

export async function writeTemporaryDocument(payload, extension = 'bin', ttlMinutes = defaultTtlMinutes) {
  if (!Buffer.isBuffer(payload) || payload.length < 1 || payload.length > 10 * 1024 * 1024) {
    throw Object.assign(new Error('Invoice files must be between 1 byte and 10 MB.'), { status: 413 });
  }
  const safeExtension = String(extension).replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  const expiresAt = new Date(Date.now() + Math.max(5, Math.min(24 * 60, Number(ttlMinutes) || defaultTtlMinutes)) * 60_000).toISOString();
  if (s3) {
    const key = `${tempPrefix}/${randomUUID()}/document.${safeExtension}`;
    await s3.send(new PutObjectCommand({Bucket:tempBucket,Key:key,Body:payload,ContentLength:payload.length,ContentType:'application/octet-stream',ServerSideEncryption:'AES256',Metadata:{expiresat:expiresAt}}));
    return {path:`s3://${tempBucket}/${key}`,expiresAt};
  }
  const directory = join(root, randomUUID());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `document.${safeExtension}`);
  try {
    await writeFile(path, payload, { flag: 'wx', mode: 0o600 });
    return { path, expiresAt };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function assertManagedPath(filePath) {
  const full = resolve(String(filePath || ''));
  if (full !== root && !full.startsWith(`${root}${sep}`)) throw Object.assign(new Error('Temporary document path is invalid.'), { status: 400 });
  return full;
}

export async function readTemporaryDocument(filePath, expiresAt) {
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    await deleteTemporaryDocument(filePath);
    throw Object.assign(new Error('This temporary download has expired. Process the invoice again to create a new download.'), { status: 410 });
  }
  try {
    if (String(filePath || '').startsWith('s3://')) {
      if (!s3) throw Object.assign(new Error('Shared temporary storage is not configured on this API instance.'), {status:503});
      const result = await s3.send(new GetObjectCommand({Bucket:tempBucket,Key:temporaryS3Key(filePath)}));
      return Buffer.from(await result.Body.transformToByteArray());
    }
    const full = assertManagedPath(filePath);
    return await readFile(full);
  }
  catch (error) {
    if (error.status) throw error;
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) throw Object.assign(new Error('This temporary download is no longer available. Process the invoice again.'), {status:410});
    if (error.code === 'ENOENT') throw Object.assign(new Error('This temporary download is no longer available. Process the invoice again.'), { status: 410 });
    throw error;
  }
}

export async function deleteTemporaryDocument(filePath) {
  if (String(filePath || '').startsWith('s3://')) {
    if (!s3) throw Object.assign(new Error('Shared temporary storage is not configured on this API instance.'), {status:503});
    await s3.send(new DeleteObjectCommand({Bucket:tempBucket,Key:temporaryS3Key(filePath)}));
    return;
  }
  const full = assertManagedPath(filePath);
  await rm(dirname(full), { recursive: true, force: true });
}

export async function cleanupTemporaryDocuments() {
  const expired = await db.prepare(`SELECT temp_path FROM temporary_documents WHERE expires_at<=?
    UNION SELECT temp_path FROM invoice_artifacts WHERE expires_at IS NOT NULL AND expires_at<=?
    UNION SELECT temp_path FROM export_jobs WHERE expires_at IS NOT NULL AND expires_at<=?`).all(new Date().toISOString(),new Date().toISOString(),new Date().toISOString());
  let removed = 0;
  for (const item of expired) {
    if (!item.temp_path) continue;
    try { await deleteTemporaryDocument(item.temp_path); removed++; }
    catch (error) { if (error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404 && error.code !== 'ENOENT') throw error; }
  }
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return removed; throw error; }
  const cutoff = Date.now() - defaultTtlMinutes * 60_000;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    try {
      const details = await stat(directory);
      if (details.mtimeMs < cutoff) { await rm(directory, { recursive: true, force: true }); removed++; }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return removed;
}

\n