import { DatabaseSync } from 'node:sqlite';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { decryptBackupFile } from '../backend/backup.mjs';

const [source,destination]=process.argv.slice(2);
if(!source||!destination){console.error('Usage: node scripts/restore-sqlite.mjs <encrypted-backup-file> <new-database-path>');process.exit(2);}
const target=resolve(destination),temp=`${target}.restore-${process.pid}`;
try{
  try{await stat(target);throw new Error('Destination already exists. Restore to a new path and stop the API before switching databases.');}catch(error){if(error.code!=='ENOENT')throw error;}
  await mkdir(dirname(target),{recursive:true});await decryptBackupFile(source,temp);
  const check=new DatabaseSync(temp);const result=check.prepare('PRAGMA integrity_check').get();check.close();
  if(result.integrity_check!=='ok')throw new Error('Restored SQLite database failed integrity_check.');
  await rename(temp,target);console.log(`Backup authenticated and SQLite integrity passed. Restored database to ${target}`);
}catch(error){await rm(temp,{force:true});console.error(error.message);process.exitCode=1;}
