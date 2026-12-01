import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const postgresUrl=process.env.DATABASE_URL;
export const databaseKind=postgresUrl?'postgres':'sqlite';
if(process.env.NODE_ENV==='production'&&!postgresUrl)throw new Error('DATABASE_URL is required in production; SQLite is only supported for local development.');
export const databasePath=postgresUrl?null:resolve(process.env.LEDGERLY_DB_PATH||'./data/ledgerly.sqlite');
let nativeDb=null,pool=null,db;

const sqliteSchema=`
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE COLLATE NOCASE,password_hash TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY,name TEXT NOT NULL,country TEXT NOT NULL DEFAULT 'DE',address_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memberships (user_id TEXT NOT NULL REFERENCES users(id),workspace_id TEXT NOT NULL REFERENCES workspaces(id),role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')),PRIMARY KEY(user_id,workspace_id));
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),plan TEXT NOT NULL DEFAULT 'starter',status TEXT NOT NULL DEFAULT 'trialing',billing_interval TEXT NOT NULL DEFAULT 'month',provider TEXT NOT NULL DEFAULT 'none',provider_customer_id TEXT,provider_subscription_id TEXT,period_ends_at TEXT,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stripe_webhook_events (id TEXT PRIMARY KEY,event_type TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS stripe_events_created ON stripe_webhook_events(created_at);
CREATE TABLE IF NOT EXISTS rate_limit_buckets (bucket_key TEXT PRIMARY KEY,window_started_at INTEGER NOT NULL,request_count INTEGER NOT NULL,expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_limit_expiry ON rate_limit_buckets(expires_at);
CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),document_number TEXT NOT NULL,direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),format TEXT NOT NULL,data_json TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(workspace_id,document_number,direction));
CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),name TEXT NOT NULL,email TEXT NOT NULL DEFAULT '',customer_number TEXT NOT NULL DEFAULT '',country TEXT NOT NULL DEFAULT 'DE',street TEXT NOT NULL DEFAULT '',postal_code TEXT NOT NULL DEFAULT '',city TEXT NOT NULL DEFAULT '',endpoint TEXT NOT NULL DEFAULT '',endpoint_scheme TEXT NOT NULL DEFAULT '',vat_id TEXT NOT NULL DEFAULT '',tax_id TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS customers_number_unique ON customers(workspace_id,customer_number) WHERE customer_number<>'';
CREATE TABLE IF NOT EXISTS validation_runs (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),filename TEXT NOT NULL,format TEXT NOT NULL,outcome TEXT NOT NULL,ruleset TEXT,report TEXT,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS invoice_artifacts (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),invoice_id TEXT NOT NULL REFERENCES invoices(id),format TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,payload BLOB NOT NULL,payload_sha256 TEXT NOT NULL,validation_id TEXT REFERENCES validation_runs(id),validation_outcome TEXT NOT NULL,created_at TEXT NOT NULL,temp_path TEXT,expires_at TEXT);
CREATE TABLE IF NOT EXISTS export_jobs (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),format TEXT NOT NULL,filename TEXT NOT NULL,payload BLOB NOT NULL,row_count INTEGER NOT NULL,created_at TEXT NOT NULL,temp_path TEXT,expires_at TEXT,payload_sha256 TEXT);
CREATE TABLE IF NOT EXISTS delivery_jobs (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),artifact_id TEXT NOT NULL REFERENCES invoice_artifacts(id),channel TEXT NOT NULL,recipient TEXT NOT NULL,status TEXT NOT NULL,provider_reference TEXT,error TEXT,created_at TEXT NOT NULL,completed_at TEXT);
CREATE TABLE IF NOT EXISTS smtp_settings (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,host TEXT NOT NULL,port INTEGER NOT NULL,username TEXT NOT NULL DEFAULT '',password_ciphertext TEXT NOT NULL DEFAULT '',sender TEXT NOT NULL,tls_mode TEXT NOT NULL CHECK(tls_mode IN ('starttls','ssl')),updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS archive_records (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),document_number TEXT NOT NULL,direction TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,format TEXT NOT NULL,payload BLOB NOT NULL,payload_sha256 TEXT NOT NULL,retention_until TEXT NOT NULL,validation_id TEXT REFERENCES validation_runs(id),created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS archive_workspace_created ON archive_records(workspace_id,created_at DESC);
CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),actor_user_id TEXT REFERENCES users(id),event_type TEXT NOT NULL,subject_id TEXT NOT NULL,details_json TEXT NOT NULL,created_at TEXT NOT NULL,previous_hash TEXT,event_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS temporary_documents (id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),validation_id TEXT REFERENCES validation_runs(id),invoice_id TEXT REFERENCES invoices(id),direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),document_number TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,format TEXT NOT NULL,outcome TEXT NOT NULL,payload_sha256 TEXT NOT NULL,temp_path TEXT NOT NULL,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,findings_json TEXT NOT NULL DEFAULT '[]',duplicate_number INTEGER NOT NULL DEFAULT 0,duplicate_file INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS temp_docs_workspace_created ON temporary_documents(workspace_id,created_at DESC);
CREATE INDEX IF NOT EXISTS temp_docs_expiry ON temporary_documents(expires_at);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TRIGGER IF NOT EXISTS archive_no_update BEFORE UPDATE ON archive_records BEGIN SELECT RAISE(ABORT,'Archive records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS archive_no_delete BEFORE DELETE ON archive_records BEGIN SELECT RAISE(ABORT,'Archive records are append-only'); END;`;

function camelAliases(sql){return sql.replace(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*)/g,(_all,name)=>`AS "${name}"`);}
function toPgSql(sql){let index=0;const aliases=camelAliases(sql);return aliases.replace(/\?/g,()=>`$${++index}`);}
function sqliteResultRows(rows){return rows;}
function sqliteStatement(statement,queryRunner){return {
  async get(...values){const row=queryRunner(statement,values).get(...values);return row;},
  async all(...values){return sqliteResultRows(queryRunner(statement,values).all(...values));},
  async run(...values){return queryRunner(statement,values).run(...values);},
};}
let sqliteQueue=Promise.resolve();
async function sqliteLock(task){const previous=sqliteQueue;let release;sqliteQueue=new Promise(resolve=>{release=resolve;});await previous;try{return await task();}finally{release();}}
function sqliteDb(handle){
  const direct={prepare(sql){return sqliteStatement(sql,statement=>handle.prepare(statement));},async exec(sql){handle.exec(sql);},async transaction(task){return sqliteLock(async()=>{handle.exec('BEGIN');try{const result=await task(sqliteDbDirect(handle));handle.exec('COMMIT');return result;}catch(error){try{handle.exec('ROLLBACK');}catch{}throw error;}});},async close(){await sqliteLock(()=>handle.close());}};
  function sqliteDbDirect(tx){return {prepare(sql){return sqliteStatement(sql,statement=>tx.prepare(statement));},async exec(sql){tx.exec(sql);}};}
  return {prepare(sql){return {get:(...args)=>sqliteLock(()=>handle.prepare(sql).get(...args)),all:(...args)=>sqliteLock(()=>handle.prepare(sql).all(...args)),run:(...args)=>sqliteLock(()=>handle.prepare(sql).run(...args))};},exec(sql){return sqliteLock(()=>handle.exec(sql));},transaction:direct.transaction,close:direct.close};
}
function pgStatement(sql,queryRunner){return {
  async get(...values){const result=await queryRunner(toPgSql(sql),values);return result.rows[0];},
  async all(...values){const result=await queryRunner(toPgSql(sql),values);return result.rows;},
  async run(...values){const result=await queryRunner(toPgSql(sql),values);return {changes:result.rowCount};},
};}
async function applyPostgresMigrations(){
  const client=await pool.connect();
  try{
    await client.query('SELECT pg_advisory_lock($1)',[169312024]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,applied_at TEXT NOT NULL)');
    const root=join(dirname(fileURLToPath(import.meta.url)),'..','migrations');
    for(const filename of readdirSync(root).filter(name=>/^\d+.*\.sql$/.test(name)).sort()){
      const version=filename.slice(0,filename.indexOf('_'));
      const existing=await client.query('SELECT version FROM schema_migrations WHERE version=$1',[version]);
      if(existing.rowCount)continue;
      await client.query('BEGIN');
      try{await client.query(readFileSync(join(root,filename),'utf8'));await client.query('INSERT INTO schema_migrations(version,applied_at) VALUES($1,$2)',[version,new Date().toISOString()]);await client.query('COMMIT');}
      catch(error){await client.query('ROLLBACK');throw error;}
    }
    await client.query(`CREATE OR REPLACE FUNCTION ledgerly_archive_is_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Archive metadata is append-only'; END $$`);
    await client.query('DROP TRIGGER IF EXISTS archive_no_update ON archive_records');
    await client.query('DROP TRIGGER IF EXISTS archive_no_delete ON archive_records');
    await client.query('CREATE TRIGGER archive_no_update BEFORE UPDATE ON archive_records FOR EACH ROW EXECUTE FUNCTION ledgerly_archive_is_immutable()');
    await client.query('CREATE TRIGGER archive_no_delete BEFORE DELETE ON archive_records FOR EACH ROW EXECUTE FUNCTION ledgerly_archive_is_immutable()');
  }finally{try{await client.query('SELECT pg_advisory_unlock($1)',[169312024]);}catch{}client.release();}
}

if(postgresUrl){
  const {Pool}=await import('pg');
  pool=new Pool({connectionString:postgresUrl,max:Math.max(2,Math.min(30,Number(process.env.PG_POOL_MAX)||10)),idleTimeoutMillis:30_000,connectionTimeoutMillis:10_000,application_name:'ledgerly-einvoicing'});
  await applyPostgresMigrations();
  db={prepare(sql){return pgStatement(sql,(query,values)=>pool.query(query,values));},async exec(sql){await pool.query(sql);},async transaction(task){const client=await pool.connect();try{await client.query('BEGIN');const tx={prepare(sql){return pgStatement(sql,(query,values)=>client.query(query,values));},async exec(sql){await client.query(sql);}};const result=await task(tx);await client.query('COMMIT');return result;}catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}},async close(){await pool.end();},async health(){await pool.query('SELECT 1');return true;}};
}else{
  mkdirSync(dirname(databasePath),{recursive:true});nativeDb=new DatabaseSync(databasePath);nativeDb.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');nativeDb.exec(sqliteSchema);
  const artifactColumns=new Set(nativeDb.prepare('PRAGMA table_info(invoice_artifacts)').all().map(column=>column.name));
  if(!artifactColumns.has('temp_path'))nativeDb.exec('ALTER TABLE invoice_artifacts ADD COLUMN temp_path TEXT');
  if(!artifactColumns.has('expires_at'))nativeDb.exec('ALTER TABLE invoice_artifacts ADD COLUMN expires_at TEXT');
  const exportColumns=new Set(nativeDb.prepare('PRAGMA table_info(export_jobs)').all().map(column=>column.name));
  if(!exportColumns.has('temp_path'))nativeDb.exec('ALTER TABLE export_jobs ADD COLUMN temp_path TEXT');
  if(!exportColumns.has('expires_at'))nativeDb.exec('ALTER TABLE export_jobs ADD COLUMN expires_at TEXT');
  if(!exportColumns.has('payload_sha256'))nativeDb.exec('ALTER TABLE export_jobs ADD COLUMN payload_sha256 TEXT');
  const wrapped=sqliteDb(nativeDb);
  db={...wrapped,async health(){await sqliteLock(()=>nativeDb.prepare('SELECT 1').get());return true;}};
}
export {nativeDb,db};
export const now=()=>new Date().toISOString();
export const id=()=>randomUUID();
