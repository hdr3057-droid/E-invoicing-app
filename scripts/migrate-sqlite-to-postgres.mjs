import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { db, databaseKind } from '../backend/db.mjs';

const sourcePath=process.argv[2]||process.env.LEDGERLY_DB_PATH||'./data/ledgerly.sqlite';
if(databaseKind!=='postgres')throw new Error('Set DATABASE_URL to the new PostgreSQL database before running this migration.');
const source=new DatabaseSync(resolve(sourcePath),{readOnly:true,enableForeignKeyConstraints:true});
const order=['users','workspaces','memberships','sessions','subscriptions','customers','invoices','validation_runs','invoice_artifacts','export_jobs','delivery_jobs','smtp_settings','archive_records','audit_events'];
const excludedTables=new Set(['temporary_documents']);
const omittedColumns=new Set(['payload','temp_path']);
try{
  const available=new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
  const tables=order.filter(table=>available.has(table)&&!excludedTables.has(table));
  const occupied=[];
  for(const table of tables){const count=Number((await db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).count);if(count)occupied.push(`${table}=${count}`);}
  if(occupied.length)throw new Error(`Migration target is not empty (${occupied.join(', ')}). Use a new PostgreSQL database; this tool never merges or overwrites records.`);
  const sourceCounts={};
  await db.transaction(async tx=>{
    for(const table of tables){
      const columns=source.prepare(`PRAGMA table_info("${table}")`).all().map(row=>row.name).filter(name=>!omittedColumns.has(name)&&!(name==='expires_at'&&['invoice_artifacts','export_jobs','temporary_documents'].includes(table)));
      if(!columns.length)continue;
      const rows=source.prepare(`SELECT ${columns.map(name=>`"${name}"`).join(',')} FROM "${table}" ORDER BY rowid`).all();
      if(!rows.length)continue;
      const targetColumns=await tx.prepare(`SELECT column_name AS name FROM information_schema.columns WHERE table_schema='public' AND table_name=?`).all(table);
      const allowed=new Set(targetColumns.map(row=>row.name)),usable=columns.filter(name=>allowed.has(name));
      if(!usable.length)continue;
      for(const row of rows){
        const values=usable.map(name=>name==='email'&&table==='users'?String(row[name]).trim().toLowerCase():row[name]);
        await tx.prepare(`INSERT INTO ${table}(${usable.map(name=>`"${name}"`).join(',')}) VALUES(${usable.map(()=>'?').join(',')})`).run(...values);
      }
      sourceCounts[table]=rows.length;
    }
  });
  await db.prepare("SELECT setval(pg_get_serial_sequence('audit_events','sequence_no'), COALESCE((SELECT MAX(sequence_no) FROM audit_events),1), EXISTS(SELECT 1 FROM audit_events))").get();
  console.log(JSON.stringify({migrated:sourceCounts,skipped:['temporary_documents'],excludedBinaryColumns:['invoice_artifacts.payload','export_jobs.payload','archive_records.payload'],source:resolve(sourcePath),destination:'postgresql'},null,2));
}finally{source.close();await db.close();}
