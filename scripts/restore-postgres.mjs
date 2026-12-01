import { restorePostgresBackup } from '../backend/backup.mjs';
const [source]=process.argv.slice(2);
if(!source||!process.env.RESTORE_DATABASE_URL){console.error('Set RESTORE_DATABASE_URL to a newly created empty database, then run: node scripts/restore-postgres.mjs <encrypted-backup.dump.enc>');process.exit(2);}
try{const result=await restorePostgresBackup(source);console.log(`Authenticated backup restored and verified in the new PostgreSQL database (${result.database}).`);}
catch(error){console.error(error.message);process.exitCode=1;}
