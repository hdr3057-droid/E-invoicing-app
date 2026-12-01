import assert from 'node:assert/strict';
import pg from 'pg';
import PDFDocument from 'pdfkit';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFile=promisify(execFileCallback);
async function pdfBuffer(make){return await new Promise((resolve,reject)=>{const doc=new PDFDocument({size:'A4',margin:54}),chunks=[];doc.on('data',chunk=>chunks.push(chunk));doc.on('error',reject);doc.on('end',()=>resolve(Buffer.concat(chunks)));make(doc);doc.end();});}

const base=process.env.SMOKE_API_URL||'http://127.0.0.1:3001',suffix=`${Date.now()}-${Math.random().toString(16).slice(2)}`,email=`container-smoke-${suffix}@example.test`,businessName=`Container Smoke ${suffix} GmbH`,client=new pg.Client({connectionString:process.env.DATABASE_URL});
let workspaceId,userId,cookie;
const request=(path,{method='GET',body,headers={}}={})=>fetch(`${base}${path}`,{method,headers:{...(body!==undefined?{'content-type':'application/json'}:{}),...(cookie?{cookie}:{}),origin:'http://localhost:3000',...headers},body:body===undefined?undefined:JSON.stringify(body)});
const json=async response=>{const value=await response.json();assert.ok(response.ok,`${response.status}: ${JSON.stringify(value)}`);return value;};
try{
  await client.connect();
  for(let attempt=0;attempt<30;attempt++){try{const response=await fetch(`${base}/healthz`);if(response.ok)break;}catch{}await new Promise(resolve=>setTimeout(resolve,500));}
  const health=await json(await request('/api/health'));assert.equal(health.storage,'postgres');assert.equal(health.databaseConnected,true);assert.equal(health.validator.running,true);
  const registered=await json(await request('/api/auth/register',{method:'POST',body:{email,password:'A-strong-container-smoke-password-2026',businessName,country:'DE',address:{city:'Berlin'}}}));
  workspaceId=registered.workspace.id;const loginResponse=await fetch(`${base}/api/auth/login`,{method:'POST',headers:{'content-type':'application/json',origin:'http://localhost:3000'},body:JSON.stringify({email,password:'A-strong-container-smoke-password-2026',remember:false})});await json(loginResponse);cookie=loginResponse.headers.get('set-cookie').split(';')[0];
  userId=(await client.query('SELECT user_id FROM memberships WHERE workspace_id=$1 LIMIT 1',[workspaceId])).rows[0].user_id;
  await json(await request('/api/workspace/profile',{method:'PUT',body:{name:businessName,country:'DE',street:'Teststrasse 1',postalCode:'10115',city:'Berlin',email,contactName:'Invoice Desk',telephone:'+49 30 12345678',vatId:'DE123456789',electronicAddress:'DE123456789',electronicAddressScheme:'9930',iban:'DE89370400440532013000'}}));
  const customer=await json(await request('/api/customers',{method:'POST',body:{name:'Buyer GmbH',email:'ap@buyer.example',customerNumber:`BUYER-${suffix}`,country:'DE',street:'Musterstrasse 2',postalCode:'20095',city:'Hamburg',endpoint:'DE987654321',endpointScheme:'9930'}}));
  const draft=await json(await request('/api/invoices',{method:'POST',body:{documentNumber:`XR-${suffix}`,direction:'outgoing',format:'XRechnung'}}));
  const invoice={issueDate:'2026-11-29',deliveryDate:'2026-11-29',dueDate:'2026-12-29',buyerReference:`PO-${suffix}`,currency:'EUR',description:'Container verification service',quantity:'2',unitPrice:'100.00',taxRate:'19',taxCategory:'S',buyer:{name:'Buyer GmbH',street:'Musterstrasse 2',postalCode:'20095',city:'Hamburg',country:'DE',email:'ap@buyer.example',endpoint:'DE987654321',endpointScheme:'9930'}};
  const artifact=await json(await request(`/api/invoices/${draft.id}/artifacts`,{method:'POST',body:{invoice,format:'xrechnung-ubl'}}));assert.equal(artifact.validation.outcome,'accepted',artifact.validation.message);
  const xmlResponse=await request(`/api/artifacts/${artifact.artifactId}/download`);assert.equal(xmlResponse.status,200);const xml=await xmlResponse.text();assert.match(xml,/XR-/);
  const zugferd=await json(await request(`/api/invoices/${draft.id}/artifacts`,{method:'POST',body:{invoice,format:'zugferd-pdf'}}));assert.equal(zugferd.validation.outcome,'accepted',zugferd.validation.message);
  const zugferdResponse=await request(`/api/artifacts/${zugferd.artifactId}/download`);assert.equal(zugferdResponse.status,200);const zugferdBytes=Buffer.from(await zugferdResponse.arrayBuffer());assert.equal(zugferdBytes.subarray(0,5).toString(),'%PDF-');
  const incoming=await json(await request('/api/inbound',{method:'POST',body:{filename:`${artifact.filename}`,mimeType:'application/xml',payloadBase64:Buffer.from(xml).toString('base64')}}));assert.equal(incoming.validation.outcome,'accepted');
  const incomingZugferd=await json(await request('/api/inbound',{method:'POST',body:{filename:`${zugferd.filename}`,mimeType:'application/pdf',payloadBase64:zugferdBytes.toString('base64')}}));assert.equal(incomingZugferd.validation.outcome,'accepted');
  const ocrDir=await mkdtemp(join(tmpdir(),'ledgerly-ocr-container-smoke-'));let scan;
  try{
    const sourcePdf=await pdfBuffer(doc=>{doc.fontSize(23).text('RECHNUNG', {continued:false});doc.moveDown();doc.fontSize(17).text('Rechnungsnummer: OCR-2026-001');doc.text('Rechnungsdatum: 29.11.2026');doc.text('Rechnungssteller: Scan Services GmbH');doc.text('Rechnungsempfaenger: Sample Buyer GmbH');doc.text('Netto: 100,00 EUR');doc.text('Mehrwertsteuer 19%: 19,00 EUR');doc.text('Gesamtbetrag: 119,00 EUR');doc.text('USt-IdNr.: DE123456789');});
    const searchable=join(ocrDir,'source.pdf'),prefix=join(ocrDir,'page');await writeFile(searchable,sourcePdf);await execFile('pdftoppm',['-f','1','-l','1','-r','220','-png',searchable,prefix],{windowsHide:true,timeout:30000});
    const image=await readFile(`${prefix}-1.png`);scan=await pdfBuffer(doc=>{doc.image(image,0,0,{fit:[487,730],align:'center',valign:'center'});});
    const scanResult=await json(await request('/api/inbound',{method:'POST',body:{filename:'scanned-invoice.pdf',mimeType:'application/pdf',payloadBase64:scan.toString('base64')}}));
    assert.equal(scanResult.validation.outcome,'not-validated');assert.equal(scanResult.invoice.extractionConfidence,'unverified-candidate');assert.equal(scanResult.invoice.invoiceNumber,'OCR-2026-001');assert.equal(scanResult.invoice.totalAmount,119);assert.equal(scanResult.invoice.seller.vatId,'DE123456789');
    await client.query('UPDATE temporary_documents SET expires_at=$1 WHERE id=$2',[new Date(Date.now()-1000).toISOString(),scanResult.temporaryDocumentId]);assert.equal((await request(scanResult.downloads.original)).status,410);
  }finally{await rm(ocrDir,{recursive:true,force:true});}
  const original=await request(incoming.downloads.original);assert.equal(original.status,200);
  const audit=await json(await request('/api/audit/verify'));assert.equal(audit.valid,true);
  const stored=await client.query(`SELECT (SELECT count(*)::int FROM invoices WHERE workspace_id=$1) AS invoices,
    (SELECT count(*)::int FROM invoice_artifacts WHERE workspace_id=$1) AS artifacts,
    (SELECT COALESCE(sum(octet_length(payload)),0)::int FROM invoice_artifacts WHERE workspace_id=$1) AS permanent_artifact_bytes,
    (SELECT count(*)::int FROM temporary_documents WHERE workspace_id=$1) AS temporary_documents`,[workspaceId]);
  assert.equal(stored.rows[0].invoices,3);assert.equal(stored.rows[0].artifacts,2);assert.equal(stored.rows[0].permanent_artifact_bytes,0);assert.equal(stored.rows[0].temporary_documents,5);
  await client.query('UPDATE temporary_documents SET expires_at=$1 WHERE id=$2',[new Date(Date.now()-1000).toISOString(),incoming.temporaryDocumentId]);
  assert.equal((await request(incoming.downloads.original)).status,410);
  console.log(JSON.stringify({ok:true,database:'postgresql',migrations:(await client.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(row=>row.version),validator:health.validator.ruleset,outbound:artifact.validation.outcome,zugferdOutbound:zugferd.validation.outcome,inboundXml:incoming.validation.outcome,inboundZugferd:incomingZugferd.validation.outcome,scannedPdfOcr:'candidate extracted; remains not-validated',tenantRows:stored.rows[0],auditChain:audit,expiredDownloadStatus:410},null,2));
}finally{
  if(workspaceId){
    await client.query('BEGIN');
    for(const table of ['delivery_jobs','temporary_documents','invoice_artifacts','export_jobs','validation_runs','audit_events','invoices','customers','smtp_settings','subscriptions'])await client.query(`DELETE FROM ${table} WHERE workspace_id=$1`,[workspaceId]);
    await client.query('DELETE FROM sessions WHERE user_id=$1',[userId]);await client.query('DELETE FROM memberships WHERE workspace_id=$1',[workspaceId]);await client.query('DELETE FROM workspaces WHERE id=$1',[workspaceId]);await client.query('DELETE FROM users WHERE id=$1',[userId]);await client.query('COMMIT');
  }
  await client.end();
}
