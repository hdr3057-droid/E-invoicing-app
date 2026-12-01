import { backupDatabase } from '../backend/backup.mjs';
const result=await backupDatabase();
if(result.skipped){console.error(result.reason);process.exitCode=1;}
else console.log(`Encrypted ${result.databaseKind} snapshot uploaded and verified: ${result.key} (${result.bytes} bytes, SHA-256 ${result.sha256}).`);
