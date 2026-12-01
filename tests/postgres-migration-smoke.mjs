import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import pg from 'pg';

const directory=await mkdtemp(join(tmpdir(),'ledgerly-migration-smoke-')),sourcePath=join(directory,'legacy.sqlite'),source=new DatabaseSync(sourcePath),baseUrl=new URL(process.env.DATABASE_URL),databaseName=`ledgerly_migration_smoke_${Date.now()}`,targetUrl=new URL(baseUrl),adminUrl=new URL(baseUrl);targetUrl.pathname=`/${databaseName}`;adminUrl.pathname='/postgres';
const ids={user:'migration-smoke-user',workspace:'migration-smoke-workspace',invoice:'migration-smoke-invoice',validation:'migration-smoke-validation',artifact:'migration-smoke-artifact',archive:'migration-smoke-archive',audit:'migration-smoke-audit',temp:'migration-smoke-temp'};let created=false;
source.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,password_hash TEXT,created_at TEXT);
CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT,country TEXT,address_json TEXT,created_at TEXT);
CREATE TABLE memberships(user_id TEXT,workspace_id TEXT,role TEXT,PRIMARY KEY(user_id,workspace_id));
CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,user_id TEXT,created_at TEXT,expires_at TEXT);
CREATE TABLE subscriptions(workspace_id TEXT PRIMARY KEY,plan TEXT,status TEXT,billing_interval TEXT,provider TEXT,provider_customer_id TEXT,provider_subscription_id TEXT,period_ends_at TEXT,updated_at TEXT);
CREATE TABLE invoices(id TEXT PRIMARY KEY,workspace_id TEXT,document_number TEXT,direction TEXT,format TEXT,data_json TEXT,created_at TEXT);
CREATE TABLE validation_runs(id TEXT PRIMARY KEY,workspace_id TEXT,filename TEXT,format TEXT,outcome TEXT,ruleset TEXT,report TEXT,created_at TEXT);
CREATE TABLE invoice_artifacts(id TEXT PRIMARY KEY,workspace_id TEXT,invoice_id TEXT,format TEXT,filename TEXT,mime_type TEXT,payload BLOB,payload_sha256 TEXT,validation_id TEXT,validation_outcome TEXT,created_at TEXT,temp_path TEXT,expires_at TEXT);
CREATE TABLE export_jobs(id TEXT PRIMARY KEY,workspace_id TEXT,format TEXT,filename TEXT,payload BLOB,row_count INTEGER,created_at TEXT,temp_path TEXT,expires_at TEXT,payload_sha256 TEXT);
CREATE TABLE smtp_settings(workspace_id TEXT PRIMARY KEY,host TEXT,port INTEGER,username TEXT,password_ciphertext TEXT,sender TEXT,tls_mode TEXT,updated_at TEXT);
CREATE TABLE archive_records(id TEXT PRIMARY KEY,workspace_id TEXT,document_number TEXT,direction TEXT,filename TEXT,mime_type TEXT,format TEXT,payload BLOB,payload_sha256 TEXT,retention_until TEXT,validation_id TEXT,created_at TEXT);
CREATE TABLE audit_events(id TEXT PRIMARY KEY,workspace_id TEXT,actor_user_id TEXT,event_type TEXT,subject_id TEXT,details_json TEXT,created_at TEXT,previous_hash TEXT,event_hash TEXT);
CREATE TABLE temporary_documents(id TEXT PRIMARY KEY,workspace_id TEXT,validation_id TEXT,invoice_id TEXT,direction TEXT,document_number TEXT,filename TEXT,mime_type TEXT,format TEXT,outcome TEXT,payload_sha256 TEXT,temp_path TEXT,expires_at TEXT,created_at TEXT,findings_json TEXT,duplicate_number INTEGER,duplicate_file INTEGER);`);
const createdAt='2026-11-29T12:00:00.000Z',email='FoundER@Example.test',details={filename:'old-invoice.pdf',digest:'sha256-demo',direction:'incoming'},eventHash=createHash('sha256').update(JSON.stringify({workspaceId:ids.workspace,actorId:ids.user,eventType:'archive.document.stored',subjectId:ids.archive,details,created:createdAt,previous:''})).digest('hex');
source.prepare('INSERT INTO users VALUES(?,?,?,?)').run(ids.user,email,'existing-password-hash',createdAt);
source.prepare('INSERT INTO workspaces VALUES(?,?,?,?,?)').run(ids.workspace,'Legacy GmbH','DE','{"city":"Berlin"}',createdAt);
source.prepare('INSERT INTO memberships VALUES(?,?,?)').run(ids.user,ids.workspace,'owner');
source.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run('legacy-session-hash',ids.user,createdAt,'2027-01-01T00:00:00.000Z');
source.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(ids.workspace,'business','active','year','stripe','cus_legacy','sub_legacy','2027-01-01T00:00:00.000Z',createdAt);
source.prepare('INSERT INTO invoices VALUES(?,?,?,?,?,?,?)').run(ids.invoice,ids.workspace,'LEGACY-001','outgoing','XRechnung','{"status":"draft"}',createdAt);
source.prepare('INSERT INTO validation_runs VALUES(?,?,?,?,?,?,?,?)').run(ids.validation,ids.workspace,'legacy.xml','xrechnung-ubl','accepted','XRechnung 3.0.2','{"messages":[]}',createdAt);
source.prepare('INSERT INTO invoice_artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(ids.artifact,ids.workspace,ids.invoice,'xrechnung-ubl','legacy.xml','application/xml',Buffer.from('<Invoice/>'),'artifact-digest',ids.validation,'accepted',createdAt,'C:/old/temp/invoice.xml','2026-11-30T00:00:00.000Z');
source.prepare('INSERT INTO export_jobs VALUES(?,?,?,?,?,?,?,?,?,?)').run('migration-export',ids.workspace,'datev-extf','legacy.csv',Buffer.from('sensitive invoice export'),1,createdAt,'C:/old/temp/export.csv','2026-11-30T00:00:00.000Z','export-digest');
source.prepare('INSERT INTO smtp_settings VALUES(?,?,?,?,?,?,?,?)').run(ids.workspace,'smtp.example.test',587,'smtp-user','encrypted-smtp-password','billing@example.test','starttls',createdAt);
source.prepare('INSERT INTO archive_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(ids.archive,ids.workspace,'LEGACY-001','outgoing','legacy.pdf','application/pdf','zugferd',Buffer.from('legacy archive PDF bytes'),'archive-digest','2034-12-31T23:59:59.999Z',ids.validation,createdAt);
source.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?,?,?,?,?)').run(ids.audit,ids.workspace,ids.user,'archive.document.stored',ids.archive,JSON.stringify(details),createdAt,'',eventHash);
source.prepare('INSERT INTO temporary_documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(ids.temp,ids.workspace,ids.validation,ids.invoice,'incoming','TEMP-001','temp.xml','application/xml','cii','accepted','temporary-digest','C:/old/temp.xml','2026-11-30T00:00:00.000Z',createdAt,'[]',0,0);source.close();
const admin=new pg.Client({connectionString:adminUrl.toString()});
try{
  await admin.connect();await admin.query(`CREATE DATABASE ${databaseName}`);created=true;await admin.end();
  process.env.DATABASE_URL=targetUrl.toString();process.env.LEDGERLY_DB_PATH=sourcePath;process.argv[2]=sourcePath;
  await import('../scripts/migrate-sqlite-to-postgres.mjs');
  const target=new pg.Client({connectionString:targetUrl.toString()});await target.connect();
  try{
    assert.equal((await target.query('SELECT email FROM users WHERE id=$1',[ids.user])).rows[0].email,'founder@example.test');
    assert.equal((await target.query('SELECT document_number FROM invoices WHERE id=$1',[ids.invoice])).rows[0].document_number,'LEGACY-001');
    assert.equal((await target.query('SELECT octet_length(payload)::int AS size,temp_path,expires_at FROM invoice_artifacts WHERE id=$1',[ids.artifact])).rows[0].size,0);
    assert.equal((await target.query('SELECT octet_length(payload)::int AS size FROM archive_records WHERE id=$1',[ids.archive])).rows[0].size,0);
    assert.equal((await target.query('SELECT password_ciphertext FROM smtp_settings WHERE workspace_id=$1',[ids.workspace])).rows[0].password_ciphertext,'encrypted-smtp-password');
    assert.equal((await target.query('SELECT count(*)::int AS count FROM temporary_documents')).rows[0].count,0);
    const event=(await target.query('SELECT event_hash,created_at FROM audit_events WHERE id=$1',[ids.audit])).rows[0];assert.equal(event.event_hash,eventHash);assert.equal(event.created_at,createdAt);
    console.log(JSON.stringify({ok:true,migration:'legacy SQLite metadata into empty PostgreSQL',emailNormalized:true,invoiceMetadataPreserved:true,smtpCiphertextPreserved:true,auditHashPreserved:true,permanentBinaryBytesMigrated:0,temporaryDocumentsMigrated:0},null,2));
  }finally{await target.end();}
}finally{
  try{if(admin._connected)await admin.end();}catch{}
  if(created){const cleanup=new pg.Client({connectionString:adminUrl.toString()});await cleanup.connect();try{await cleanup.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);}finally{await cleanup.end();}}
  await rm(directory,{recursive:true,force:true});
}
