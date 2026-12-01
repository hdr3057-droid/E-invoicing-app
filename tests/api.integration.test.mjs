import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

async function freePort(){const server=net.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}
test('API keeps accounts isolated, creates draft metadata, and deduplicates signed Stripe events',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'ledgerly-api-test-')),port=await freePort(),database=join(directory,'test.sqlite'),base=`http://127.0.0.1:${port}`,stripeSecret='Unit-test-webhook-secret-only';
  const env={...process.env,NODE_ENV:'development',API_HOST:'127.0.0.1',API_PORT:String(port),LEDGERLY_DB_PATH:database,LEDGERLY_TEMP_DIR:join(directory,'temporary'),WEB_ORIGINS:'http://localhost:3000',KOSIT_DISABLED:'true',STRIPE_WEBHOOK_SECRET:stripeSecret};
  delete env.DATABASE_URL;delete env.PORT;delete env.BACKUP_S3_BUCKET;
  const child=spawn(process.execPath,['backend/server.mjs'],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});let log='';child.stdout.on('data',chunk=>log+=chunk);child.stderr.on('data',chunk=>log+=chunk);
  t.after(async()=>{child.kill('SIGTERM');await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,3000))]);await rm(directory,{recursive:true,force:true});});
  let ready=false;for(let i=0;i<80;i++){if(child.exitCode!==null)break;try{const response=await fetch(`${base}/healthz`);if(response.ok){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,150));}
  assert.ok(ready,`API did not become healthy. ${log}`);
  const request=(path,{cookie,...options}={})=>fetch(`${base}${path}`,{...options,headers:{...(options.body?{'content-type':'application/json'}:{}),...(options.headers||{}),...(cookie?{cookie}:{}),origin:'http://localhost:3000'}});
  const create=async(email,businessName)=>request('/api/auth/register',{method:'POST',body:JSON.stringify({email,password:'A-strong-test-password-2026',businessName,country:'DE',address:{city:'Berlin'}})});
  const first=await create('founder-one@example.test','Founder One GmbH');assert.equal(first.status,201);const sessionA=first.headers.get('set-cookie').split(';')[0];
  const second=await create('founder-two@example.test','Founder Two GmbH');assert.equal(second.status,201);const sessionB=second.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/auth/me',{cookie:sessionA})).status,200);
  const profile=await request('/api/workspace/profile',{cookie:sessionA,method:'PUT',body:JSON.stringify({name:'Founder One GmbH',country:'DE',city:'Berlin',street:'Teststrasse 1',postalCode:'10115'})});assert.equal(profile.status,200);
  const customer=await request('/api/customers',{cookie:sessionA,method:'POST',body:JSON.stringify({name:'Buyer GmbH',email:'ap@buyer.example',customerNumber:'BUYER-1',country:'DE',city:'Hamburg'})});assert.equal(customer.status,201);
  assert.equal((await request('/api/customers',{cookie:sessionA})).status,200);
  const invoice=await request('/api/invoices',{cookie:sessionA,method:'POST',body:JSON.stringify({documentNumber:'DRAFT-001',direction:'outgoing',format:'XRechnung'})});assert.equal(invoice.status,201);
  assert.equal((await request('/api/invoices',{cookie:sessionA,method:'POST',body:JSON.stringify({documentNumber:'DRAFT-001',direction:'outgoing'})})).status,409);
  const ownInvoices=await request('/api/invoices',{cookie:sessionA}),otherInvoices=await request('/api/invoices',{cookie:sessionB});
  assert.equal((await ownInvoices.json()).items.length,1);assert.equal((await otherInvoices.json()).items.length,0);
  await request('/api/auth/logout',{cookie:sessionA,method:'POST'});assert.equal((await request('/api/auth/me',{cookie:sessionA})).status,401);
  assert.equal((await request('/api/auth/login',{method:'POST',body:JSON.stringify({email:'founder-one@example.test',password:'wrong-password'})})).status,401);
  const login=await request('/api/auth/login',{method:'POST',body:JSON.stringify({email:'founder-one@example.test',password:'A-strong-test-password-2026',remember:false})});assert.equal(login.status,200);assert.equal((await request('/api/auth/me',{cookie:login.headers.get('set-cookie').split(';')[0]})).status,200);
  const event=JSON.stringify({id:'evt_test_deduplicate_001',type:'invoice.payment_succeeded',data:{object:{}}}),timestamp=String(Math.floor(Date.now()/1000)),signature=createHmac('sha256',stripeSecret).update(`${timestamp}.${event}`).digest('hex'),headers={'content-type':'application/json','stripe-signature':`t=${timestamp},v1=${signature}`};
  assert.equal((await request('/api/stripe/webhook',{method:'POST',headers,body:event})).status,200);assert.equal((await request('/api/stripe/webhook',{method:'POST',headers,body:event})).status,200);
  const databaseHandle=new DatabaseSync(database,{readOnly:true});
  try{assert.equal(databaseHandle.prepare('SELECT COUNT(*) AS count FROM stripe_webhook_events WHERE id=?').get('evt_test_deduplicate_001').count,1);assert.equal(databaseHandle.prepare('SELECT COUNT(*) AS count FROM invoice_artifacts').get().count,0);assert.equal(databaseHandle.prepare('SELECT data_json FROM invoices WHERE document_number=?').get('DRAFT-001').data_json,'{"status":"draft"}');}
  finally{databaseHandle.close();}
});
