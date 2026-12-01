import { createHash, randomUUID } from 'node:crypto';
import { db, id, now, databaseKind } from './db.mjs';

const auditOrder=databaseKind==='postgres'?'sequence_no':'rowid';
async function auditInTransaction(tx,{workspaceId,actorId,eventType,subjectId,details={},created=now()}){
  if(databaseKind==='postgres')await tx.prepare('SELECT id FROM workspaces WHERE id=? FOR UPDATE').get(workspaceId);
  const last=await tx.prepare(`SELECT event_hash,created_at FROM audit_events WHERE workspace_id=? ORDER BY ${auditOrder} DESC LIMIT 1`).get(workspaceId);
  const createdAt=last&&Date.parse(created)<=Date.parse(last.created_at)?new Date(Date.parse(last.created_at)+1).toISOString():created;
  const previous=last?.event_hash||'';
  const data=JSON.stringify({workspaceId,actorId,eventType,subjectId,details,created:createdAt,previous});
  const eventHash=createHash('sha256').update(data).digest('hex');
  await tx.prepare(`INSERT INTO audit_events(id,workspace_id,actor_user_id,event_type,subject_id,details_json,created_at,previous_hash,event_hash)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(id(),workspaceId,actorId,eventType,subjectId,JSON.stringify(details),createdAt,previous,eventHash);
  return eventHash;
}
export async function appendAudit(event){return db.transaction(tx=>auditInTransaction(tx,event));}

export async function storeArchive({workspaceId,actorId,documentNumber,direction,filename,mimeType,format,payload,validationId=null,documentDate=null}){
  if(!Buffer.isBuffer(payload)||payload.length===0||payload.length>10*1024*1024)throw Object.assign(new Error('Document must be between 1 byte and 10 MB.'),{status:413});
  const created=now(),recordId=randomUUID(),years=Math.max(1,Math.min(30,Number(process.env.LEDGERLY_RETENTION_YEARS)||8));
  const dateMatch=String(documentDate||'').match(/^(\d{4})-\d{2}-\d{2}$/),startYear=dateMatch?Number(dateMatch[1]):new Date(created).getUTCFullYear();
  const retention=new Date(Date.UTC(startYear+years,11,31,23,59,59,999)),digest=createHash('sha256').update(payload).digest('hex');
  await db.transaction(async tx=>{
    await tx.prepare(`INSERT INTO archive_records(id,workspace_id,document_number,direction,filename,mime_type,format,payload,payload_sha256,retention_until,validation_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(recordId,workspaceId,documentNumber,direction,filename,mimeType,format,payload,digest,retention.toISOString(),validationId,created);
    await auditInTransaction(tx,{workspaceId,actorId,eventType:'archive.document.stored',subjectId:recordId,details:{filename,digest,direction},created});
  });
  return {id:recordId,documentNumber,filename,format,sha256:digest,retentionUntil:retention.toISOString(),createdAt:created,validationId};
}
export async function listArchive(workspaceId,limit=100){
  return db.prepare(`SELECT id,document_number AS documentNumber,direction,filename,mime_type AS mimeType,format,payload_sha256 AS sha256,retention_until AS retentionUntil,validation_id AS validationId,created_at AS createdAt
    FROM archive_records WHERE workspace_id=? ORDER BY created_at DESC LIMIT ?`).all(workspaceId,Math.min(Math.max(Number(limit)||100,1),200));
}
export async function getArchive(workspaceId,recordId){return await db.prepare('SELECT * FROM archive_records WHERE workspace_id=? AND id=?').get(workspaceId,recordId)||null;}
export async function verifyArchiveChain(workspaceId){
  const rows=await db.prepare(`SELECT event_type,subject_id,details_json,created_at,previous_hash,event_hash,actor_user_id FROM audit_events WHERE workspace_id=? ORDER BY ${auditOrder}`).all(workspaceId);
  let previous='';
  for(const row of rows){
    if((row.previous_hash||'')!==previous)return {valid:false,checked:rows.length};
    const data=JSON.stringify({workspaceId,actorId:row.actor_user_id,eventType:row.event_type,subjectId:row.subject_id,details:JSON.parse(row.details_json),created:row.created_at,previous});
    const hash=createHash('sha256').update(data).digest('hex');if(hash!==row.event_hash)return {valid:false,checked:rows.length};previous=row.event_hash;
  }
  return {valid:true,checked:rows.length};
}
