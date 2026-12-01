import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { encryptBackupFile, restorePostgresBackup } from '../backend/backup.mjs';

const execFile=promisify(execFileCallback),password='Container-only-backup-restore-smoke-secret-2026',directory=await mkdtemp(join(tmpdir(),'ledgerly-pg-backup-restore-')),dump=join(directory,'snapshot.dump'),encrypted=join(directory,'snapshot.dump.enc'),baseUrl=process.env.DATABASE_URL;
if(!baseUrl)throw new Error('DATABASE_URL is required.');
const sourceUrl=new URL(baseUrl),databaseName=`ledgerly_restore_smoke_${Date.now()}`,restoreUrl=new URL(baseUrl);restoreUrl.pathname=`/${databaseName}`;
const env={...process.env,PGHOST:sourceUrl.hostname,PGPORT:sourceUrl.port||'5432',PGDATABASE:decodeURIComponent(sourceUrl.pathname.slice(1)),PGUSER:decodeURIComponent(sourceUrl.username),PGPASSWORD:decodeURIComponent(sourceUrl.password),PGSSLMODE:sourceUrl.searchParams.get('sslmode')||'prefer'};
const adminUrl=new URL(baseUrl);adminUrl.pathname='/postgres';const admin=new pg.Client({connectionString:adminUrl.toString()});let created=false;
try{
  await execFile('/usr/lib/postgresql/16/bin/pg_dump',['--format=custom','--no-owner','--no-acl','--file',dump],{env,windowsHide:true,timeout:120000,maxBuffer:1000000});
  const encryptedInfo=await encryptBackupFile(dump,encrypted,password);assert.ok(encryptedInfo.bytes>100);
  await admin.connect();await admin.query(`CREATE DATABASE ${databaseName}`);created=true;await admin.end();
  process.env.BACKUP_ENCRYPTION_PASSWORD=password;
  const restored=await restorePostgresBackup(encrypted,restoreUrl.toString());assert.equal(restored.verified,true);
  await assert.rejects(restorePostgresBackup(encrypted,restoreUrl.toString()),/destination is not empty/i);
  const verify=new pg.Client({connectionString:restoreUrl.toString()});await verify.connect();
  try{const migrations=await verify.query('SELECT version FROM schema_migrations ORDER BY version');assert.deepEqual(migrations.rows.map(row=>row.version),['001','002']);const functionRow=await verify.query("SELECT count(*)::int AS count FROM pg_proc WHERE proname='ledgerly_archive_is_immutable'");assert.equal(functionRow.rows[0].count,1);}
  finally{await verify.end();}
  console.log(JSON.stringify({ok:true,format:'PostgreSQL 16 custom dump + AES-256-GCM',encryptedBytes:encryptedInfo.bytes,restore:'new empty PostgreSQL database',verified:true,refusedNonEmptyTarget:true,migrations:['001','002']},null,2));
}finally{
  try{if(admin._connected)await admin.end();}catch{}
  if(created){const cleanup=new pg.Client({connectionString:adminUrl.toString()});await cleanup.connect();try{await cleanup.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);}finally{await cleanup.end();}}
  await rm(directory,{recursive:true,force:true});
}
