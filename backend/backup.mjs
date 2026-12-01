import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { S3Client, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const execFile=promisify(execFileCallback),MAGIC=Buffer.from('LEDGERLYBK1');
const SALT_BYTES=16,IV_BYTES=12,TAG_BYTES=16,HEADER_BYTES=MAGIC.length+SALT_BYTES+IV_BYTES;
function encryptionKey(password,salt){return scryptSync(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024});}
function secret(){const value=process.env.BACKUP_ENCRYPTION_PASSWORD;if(!value||value.length<24)throw new Error('Set BACKUP_ENCRYPTION_PASSWORD to a strong secret of at least 24 characters.');return value;}

export async function encryptBackupFile(input,output,password=secret()){
  const salt=randomBytes(SALT_BYTES),iv=randomBytes(IV_BYTES),cipher=createCipheriv('aes-256-gcm',encryptionKey(password,salt),iv);
  await mkdir(dirname(resolve(output)),{recursive:true});
  await writeFile(output,Buffer.concat([MAGIC,salt,iv]),{mode:0o600});
  await pipeline(createReadStream(input),cipher,createWriteStream(output,{flags:'a',mode:0o600}));
  await appendFile(output,cipher.getAuthTag());await chmod(output,0o600);
  return {sha256:await fileHash(output),bytes:(await stat(output)).size};
}

export async function decryptBackupFile(input,output,password=secret()){
  const file=resolve(input),size=(await stat(file)).size;
  if(size<HEADER_BYTES+TAG_BYTES)throw new Error('Encrypted backup is truncated.');
  const descriptor=await open(file,'r'),header=Buffer.alloc(HEADER_BYTES),tag=Buffer.alloc(TAG_BYTES);
  try{await descriptor.read(header,0,HEADER_BYTES,0);await descriptor.read(tag,0,TAG_BYTES,size-TAG_BYTES);}finally{await descriptor.close();}
  if(!header.subarray(0,MAGIC.length).equals(MAGIC))throw new Error('Backup format is not recognized.');
  const salt=header.subarray(MAGIC.length,MAGIC.length+SALT_BYTES),iv=header.subarray(MAGIC.length+SALT_BYTES,HEADER_BYTES),decipher=createDecipheriv('aes-256-gcm',encryptionKey(password,salt),iv);
  decipher.setAuthTag(tag);await mkdir(dirname(resolve(output)),{recursive:true});
  try{
    await pipeline(createReadStream(file,{start:HEADER_BYTES,end:size-TAG_BYTES-1}),decipher,createWriteStream(output,{flags:'wx',mode:0o600}));
    return {bytes:(await stat(output)).size};
  }catch(error){await rm(output,{force:true});throw new Error(`Backup decryption/authentication failed: ${error.message}`);}
}

async function fileHash(path){const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);return hash.digest('hex');}
function postgresEnv(databaseUrl){
  const url=new URL(databaseUrl);if(!['postgres:','postgresql:'].includes(url.protocol))throw new Error('DATABASE_URL must use PostgreSQL.');
  const query=url.searchParams,env={...process.env,PGHOST:url.hostname,PGPORT:url.port||'5432',PGDATABASE:decodeURIComponent(url.pathname.slice(1)),PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),PGSSLMODE:query.get('sslmode')||process.env.PGSSLMODE||'prefer'};
  if(query.has('sslmode'))query.delete('sslmode');
  return {env,query};
}
function s3Client(region){return new S3Client({region,endpoint:process.env.BACKUP_S3_ENDPOINT||undefined,forcePathStyle:process.env.BACKUP_S3_FORCE_PATH_STYLE==='true'});}
async function runPgDump(snapshot){
  const databaseUrl=process.env.DATABASE_URL;if(!databaseUrl)throw new Error('DATABASE_URL is required for PostgreSQL backups.');
  const {env}=postgresEnv(databaseUrl),bin=process.env.PG_DUMP_BIN||'pg_dump';
  try{await execFile(bin,['--format=custom','--no-owner','--no-acl','--file',snapshot],{env,windowsHide:true,timeout:15*60_000,maxBuffer:2_000_000});}
  catch(error){if(error.code==='ENOENT')throw new Error('pg_dump was not found. Use the API container image or install the PostgreSQL client matching the server major version.');throw new Error(`PostgreSQL dump failed: ${(error.stderr||error.message).trim().slice(0,800)}`);}
}
async function pruneRemote(s3,bucket,prefix,keep){
  const objects=[];let token;
  do{const page=await s3.send(new ListObjectsV2Command({Bucket:bucket,Prefix:`${prefix}/`,ContinuationToken:token}));objects.push(...(page.Contents||[]));token=page.IsTruncated?page.NextContinuationToken:undefined;}while(token);
  const backups=objects.filter(item=>/^ledgerly-\d{4}-\d{2}-\d{2}T.*\.(?:dump|sqlite)\.enc$/.test(item.Key?.slice(prefix.length+1)||'')).sort((a,b)=>new Date(b.LastModified||0)-new Date(a.LastModified||0));
  for(let offset=keep;offset<backups.length;offset+=1000){const batch=backups.slice(offset,offset+1000);if(batch.length)await s3.send(new DeleteObjectsCommand({Bucket:bucket,Delete:{Objects:batch.map(item=>({Key:item.Key})),Quiet:true}}));}
}

export async function backupDatabase(){
  const {db,databaseKind,databasePath}=await import('./db.mjs');
  const bucket=process.env.BACKUP_S3_BUCKET;if(!bucket)return {skipped:true,reason:'BACKUP_S3_BUCKET is not configured.'};
  const password=secret(),prefix=String(process.env.BACKUP_S3_PREFIX||'ledgerly/database').replace(/^\/+|\/+$/g,''),region=process.env.AWS_REGION||'eu-central-1';
  const localRoot=resolve(process.env.BACKUP_LOCAL_DIR||(databasePath?join(dirname(databasePath),'backups'):join(tmpdir(),'ledgerly-backups')));
  await mkdir(localRoot,{recursive:true});
  const tempRoot=await mkdtemp(join(tmpdir(),'ledgerly-db-backup-'));
  const stamp=new Date().toISOString().replace(/[:.]/g,'-'),extension=databaseKind==='postgres'?'dump':'sqlite',snapshot=join(tempRoot,`snapshot-${stamp}.${extension}`),encrypted=join(localRoot,`ledgerly-${stamp}.${extension}.enc`);
  try{
    if(databaseKind==='postgres')await runPgDump(snapshot);
    else {const escaped=snapshot.replaceAll("'","''");await db.exec(`VACUUM INTO '${escaped}'`);}
    const details=await encryptBackupFile(snapshot,encrypted,password),s3=s3Client(region);
    const objectKey=`${prefix}/ledgerly-${stamp}.${extension}.enc`;
    await s3.send(new PutObjectCommand({Bucket:bucket,Key:objectKey,Body:createReadStream(encrypted),ContentLength:details.bytes,ContentType:'application/octet-stream',ServerSideEncryption:'AES256',Metadata:{sha256:details.sha256,format:`ledgerly-encrypted-${databaseKind}-v1`}}));
    const stored=await s3.send(new HeadObjectCommand({Bucket:bucket,Key:objectKey}));
    if(Number(stored.ContentLength)!==details.bytes||stored.Metadata?.sha256!==details.sha256)throw new Error('Off-site backup verification did not match the uploaded encrypted file.');
    const retention=Math.max(2,Math.min(365,Number(process.env.BACKUP_S3_RETENTION)||35));
    await pruneRemote(s3,bucket,prefix,retention);
    const localRetention=Math.max(2,Math.min(180,Number(process.env.BACKUP_LOCAL_RETENTION)||14));
    const files=(await readdir(localRoot)).filter(name=>name.endsWith('.enc')).sort().reverse();
    for(const old of files.slice(localRetention))await rm(join(localRoot,old),{force:true});
    return {skipped:false,key:objectKey,bytes:details.bytes,sha256:details.sha256,localFile:basename(encrypted),databaseKind};
  }finally{await rm(tempRoot,{recursive:true,force:true});}
}

export async function restorePostgresBackup(input,databaseUrl=process.env.RESTORE_DATABASE_URL){
  if(!databaseUrl)throw new Error('Set RESTORE_DATABASE_URL to a newly created, empty PostgreSQL database.');
  const temporary=await mkdtemp(join(tmpdir(),'ledgerly-restore-')),dump=join(temporary,'restore.dump');
  try{
    await decryptBackupFile(input,dump);
    const {env}=postgresEnv(databaseUrl),{Client}=await import('pg'),client=new Client({connectionString:databaseUrl,application_name:'ledgerly-safe-restore-check'});
    await client.connect();
    try{
      const result=await client.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='public'");
      if(result.rows[0].count!==0)throw new Error('Restore destination is not empty. Create a new database and restore there; existing data is never overwritten.');
    }finally{await client.end();}
    const bin=process.env.PG_RESTORE_BIN||'pg_restore';
    await execFile(bin,['--no-owner','--no-acl','--exit-on-error','--single-transaction','--dbname',env.PGDATABASE,dump],{env,windowsHide:true,timeout:30*60_000,maxBuffer:2_000_000});
    const verify=new Client({connectionString:databaseUrl,application_name:'ledgerly-safe-restore-verify'});await verify.connect();
    try{await verify.query('SELECT id FROM users LIMIT 1');await verify.query('SELECT id FROM workspaces LIMIT 1');await verify.query('SELECT version FROM schema_migrations ORDER BY version');}
    finally{await verify.end();}
    return {restored:true,database:'postgres',verified:true};
  }finally{await rm(temporary,{recursive:true,force:true});}
}
