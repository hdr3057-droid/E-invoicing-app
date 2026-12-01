import { backupDatabase } from '../backend/backup.mjs';
const result=await backupDatabase();
if(result.skipped){console.error(result.reason);process.exitCode=1;}
else console.log(`Encrypted database backup verified in object storage: ${result.key} (${result.bytes} bytes, SHA-256 ${result.sha256}).`);
