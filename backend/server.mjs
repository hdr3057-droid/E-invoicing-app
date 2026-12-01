import express from 'express';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { db, id, now, databaseKind } from './db.mjs';
import { issueSession, login, readSession, register, revokeSession } from './auth.mjs';
import { appendAudit, getArchive, listArchive, verifyArchiveChain } from './archive.mjs';
import { extractDocumentDate, getValidatorStatus, validateXml } from './validator.mjs';
import { parseInvoiceXml } from './workflows/parser.mjs';
import { buildInvoiceModel, generateCiiInvoice, generateXRechnungUbl } from './workflows/model.mjs';
import { combineZugferdPdf, extractCiiFromPdf, getMustangStatus, validateZugferdFile } from './workflows/mustang.mjs';
import { buildDatevBookingExport } from './workflows/datev.mjs';
import { sendInvoiceEmail } from './workflows/email.mjs';
import { decryptSecret, encryptSecret } from './secrets.mjs';
import { cleanupTemporaryDocuments, deleteTemporaryDocument, readTemporaryDocument, writeTemporaryDocument } from './workflows/temp-files.mjs';
import { assessInvoiceQuality } from './workflows/quality.mjs';
import { extractOrdinaryPdfCandidates } from './workflows/ocr.mjs';
import { generateInvoicePdf } from './workflows/pdf.mjs';
import { backupDatabase } from './backup.mjs';

const port = Number(process.env.PORT || process.env.API_PORT || 3001);
const allowedOrigins = new Set(String(process.env.WEB_ORIGINS || process.env.WEB_ORIGIN || 'http://localhost:3000,http://localhost:8000').split(',').map(origin=>origin.trim()).filter(Boolean));
const allowedOrigin = [...allowedOrigins][0] || 'http://localhost:3000';
const devOrigins = new Set([...allowedOrigins,'http://localhost:3000','http://127.0.0.1:3000','http://localhost:8000','http://127.0.0.1:8000']);
const production = process.env.NODE_ENV === 'production';
const cookieName = production ? '__Host-ledgerly_session' : 'ledgerly_session';
const limits = new Map();
const configuredApiInstances = Math.max(1, Number(process.env.API_INSTANCE_COUNT) || 1);
if (configuredApiInstances > 1 && (databaseKind !== 'postgres' || !process.env.TEMP_S3_BUCKET?.trim())) {
  throw new Error('Multiple API instances require PostgreSQL shared state and TEMP_S3_BUCKET shared temporary storage.');
}
function json(res, status, data, headers = {}) { res.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', ...headers }); res.end(JSON.stringify(data)); }
function cookie(token, maxAge = 30 * 86400) { const age=token?(maxAge?`; Max-Age=${maxAge}`:''):'; Max-Age=0'; return `${cookieName}=${token || ''}; Path=/; HttpOnly; SameSite=${production?'None':'Lax'}${age}${production ? '; Secure' : ''}`; }
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(part => { const index=part.indexOf('='); return index<0?null:[part.slice(0,index).trim(),part.slice(index+1).trim()]; }).filter(Boolean)); }
async function body(req, max = 12 * 1024 * 1024) {
  const chunks=[]; let length=0;
  for await (const chunk of req) { length += chunk.length; if (length > max) throw Object.assign(new Error('Request is too large.'),{status:413}); chunks.push(chunk); }
  const raw=Buffer.concat(chunks);
  if (req.headers['content-type']?.includes('application/json')) { try { return { raw, data: JSON.parse(raw.toString('utf8') || '{}') }; } catch { throw Object.assign(new Error('Invalid JSON body.'),{status:400}); } }
  return { raw, data: {} };
}
async function rateLimit(req, res, key, max = 12, windowMs = 15 * 60_000) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown', nowMs = Date.now();
  const ipHash = createHmac('sha256',process.env.RATE_LIMIT_HASH_KEY||process.env.LEDGERLY_ENCRYPTION_KEY||'ledgerly-local-rate-limit').update(ip).digest('hex');
  const bucketKey = `${key}:${ipHash}`;
  let count, expiresAt;
  if (databaseKind === 'postgres') {
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    const bucket = await db.prepare(`INSERT INTO rate_limit_buckets(bucket_key,window_started_at,request_count,expires_at) VALUES(?,?,1,?)
      ON CONFLICT(bucket_key) DO UPDATE SET
        request_count=CASE WHEN rate_limit_buckets.window_started_at=excluded.window_started_at THEN rate_limit_buckets.request_count+1 ELSE 1 END,
        window_started_at=excluded.window_started_at,expires_at=excluded.expires_at
      RETURNING request_count,expires_at`).get(bucketKey,windowStart,windowStart+windowMs);
    count=Number(bucket.request_count);expiresAt=Number(bucket.expires_at);
  } else {
    const bucket = limits.get(bucketKey) || {count:0,start:nowMs};
    if (nowMs - bucket.start >= windowMs) { bucket.count=0;bucket.start=Math.floor(nowMs/windowMs)*windowMs; }
    bucket.count++;limits.set(bucketKey,bucket);count=bucket.count;expiresAt=bucket.start+windowMs;
    if(limits.size>100_000){const oldest=limits.keys().next().value;if(oldest!==undefined)limits.delete(oldest);}
  }
  if (count > max) { json(res,429,{error:'Too many attempts. Try again later.'},{'retry-after':String(Math.max(1,Math.ceil((expiresAt-nowMs)/1000)))}); return false; }
  return true;
}
function setCors(req,res) {
  const origin=req.headers.origin;
  if (origin && !(production ? allowedOrigins.has(origin) : devOrigins.has(origin))) return false;
  if (origin) { res.setHeader('access-control-allow-origin',origin); res.setHeader('vary','Origin'); res.setHeader('access-control-allow-credentials','true'); }
  res.setHeader('x-content-type-options','nosniff'); res.setHeader('referrer-policy','no-referrer');
  res.setHeader('x-frame-options','DENY'); res.setHeader('cross-origin-resource-policy','same-site');
  res.setHeader('access-control-allow-headers','content-type'); res.setHeader('access-control-allow-methods','GET,POST,PUT,OPTIONS');
  return true;
}
async function requireSession(req,res) {
  const session=await readSession(cookies(req)[cookieName]);
  if (!session) { json(res,401,{error:'Please sign in.'}); return null; }
  return session;
}
function safeName(value) { return String(value || 'invoice.xml').replace(/[\\/"\0-\x1f\x7f]/g,'_').slice(0,180); }
function compactReport(report){
  if(!report)return null;
  const source=String(report);
  const messages=[...source.matchAll(/<rep:message\b([^>]*)>([\s\S]*?)<\/rep:message>/gi)].map(match=>({code:match[1].match(/\bcode="([^"]+)"/)?.[1]||'',severity:match[1].match(/\blevel="([^"]+)"/)?.[1]||'info',message:match[2].replace(/<[^>]+>/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/\s+/g,' ').trim()}));
  if(messages.length)return JSON.stringify({messages});
  if(source.startsWith('{')){try{const parsed=JSON.parse(source);return JSON.stringify(Object.fromEntries(Object.entries(parsed).map(([key,value])=>[key,typeof value==='string'?compactReport(value):value])));}catch{}}
  return JSON.stringify({summary:'Detailed engine output was not retained; re-run validation for a fresh report.'});
}
function countryCode(value) { const raw=String(value||'DE').trim(); const map={germany:'DE',deutschland:'DE',austria:'AT',österreich:'AT',netherlands:'NL',niederlande:'NL',france:'FR',frankreich:'FR',other:'DE'}; return (map[raw.toLowerCase()]||raw).toUpperCase().slice(0,2); }

async function stripeCheckout(workspaceId, email, plan, interval) {
  const priceKey=`STRIPE_PRICE_${plan.toUpperCase()}_${interval.toUpperCase()}`;
  const price=process.env[priceKey], secret=process.env.STRIPE_SECRET_KEY;
  if (!secret || !price) throw Object.assign(new Error('Stripe is not configured for this plan. Set the server-side Stripe secret and price ID.'),{status:503});
  const params=new URLSearchParams({mode:'subscription',success_url:`${allowedOrigin}/billing.html?checkout=success`,cancel_url:`${allowedOrigin}/billing.html?checkout=cancelled`,customer_email:email,'line_items[0][price]':price,'line_items[0][quantity]':'1','metadata[workspaceId]':workspaceId,'metadata[plan]':plan,'subscription_data[metadata][workspaceId]':workspaceId,'subscription_data[metadata][plan]':plan});
  const response=await fetch('https://api.stripe.com/v1/checkout/sessions',{method:'POST',headers:{authorization:`Bearer ${secret}`,'content-type':'application/x-www-form-urlencoded'},body:params});
  const result=await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error?.message || 'Stripe checkout could not be created.'),{status:502});
  return result;
}

async function route(req,res) {
  if (!setCors(req,res)) return json(res,403,{error:'Origin is not allowed.'});
  if (req.method==='OPTIONS') { res.writeHead(204); return res.end(); }
  const url=new URL(req.url,`http://${req.headers.host || 'localhost'}`), path=url.pathname;
  if (path==='/api/health' && req.method==='GET') return json(res,200,{ok:true,service:'ledgerly-api',storage:databaseKind,databaseConnected:await db.health(),validator:await getValidatorStatus(),mustang:getMustangStatus()});

  if (path==='/api/auth/register' && req.method==='POST') {
    if (!await rateLimit(req,res,'register',6)) return;
    const {data}=await body(req,32_000);
    data.country=countryCode(data.country);data.address={...(data.address||{}),country:data.country};
    try {
      const account=await register(data);
      const token=await issueSession(account.userId);
      await appendAudit({workspaceId:account.workspaceId,actorId:account.userId,eventType:'auth.workspace.created',subjectId:account.workspaceId,details:{email:account.email}});
      return json(res,201,{user:{email:account.email},workspace:{id:account.workspaceId,name:data.businessName || 'My workspace'},subscription:{plan:'starter',status:'trialing'}},{'set-cookie':cookie(token)});
    } catch(error) { if (error.code==='SQLITE_CONSTRAINT_UNIQUE'||error.code==='23505'||/UNIQUE constraint failed|duplicate key value/i.test(error.message)) error.status=409; throw error; }
  }
  if (path==='/api/auth/login' && req.method==='POST') {
    if (!await rateLimit(req,res,'login',10)) return;
    const {data}=await body(req,16_000), user=await login(data.email,data.password), remember=Boolean(data.remember), token=await issueSession(user.id,remember);
    const session=await readSession(token);
    await appendAudit({workspaceId:session.workspace_id,actorId:user.id,eventType:'auth.session.created',subjectId:user.id});
    return json(res,200,{user:{email:user.email},workspace:{id:session.workspace_id,name:session.workspace_name}},{'set-cookie':cookie(token,remember?30*86400:null)});
  }
  if (path==='/api/auth/logout' && req.method==='POST') {
    const token=cookies(req)[cookieName], session=await readSession(token);
    if (session) await appendAudit({workspaceId:session.workspace_id,actorId:session.user_id,eventType:'auth.session.revoked',subjectId:session.user_id});
    await revokeSession(token); return json(res,200,{ok:true},{'set-cookie':cookie('',0)});
  }
  if (path==='/api/auth/me' && req.method==='GET') {
    const session=await readSession(cookies(req)[cookieName]);
    return session ? json(res,200,{user:{id:session.user_id,email:session.email},workspace:{id:session.workspace_id,name:session.workspace_name,role:session.role}}) : json(res,401,{error:'Please sign in.'});
  }

  if (path==='/api/stripe/webhook' && req.method==='POST') {
    const {raw}=await body(req,2_000_000), secret=process.env.STRIPE_WEBHOOK_SECRET, signature=req.headers['stripe-signature'];
    if (!secret || !signature) return json(res,503,{error:'Stripe webhook is not configured.'});
    const entries=String(signature).split(',').map(value=>value.trim().split(/=(.*)/s)).filter(parts=>parts.length>1),timestamp=entries.find(([key])=>key==='t')?.[1],signatures=entries.filter(([key])=>key==='v1').map(([,value])=>value);
    const expected=createHmac('sha256',secret).update(`${timestamp}.${raw.toString('utf8')}`).digest('hex');
    let validSignature=false;
    for(const signatureValue of signatures){const received=Buffer.from(signatureValue,'hex'),digest=Buffer.from(expected,'hex');if(received.length===digest.length&&timingSafeEqual(digest,received))validSignature=true;}
    if(!timestamp||!signatures.length||Math.abs(Date.now()/1000-Number(timestamp))>300||!validSignature)return json(res,400,{error:'Invalid webhook signature.'});
    let event;try{event=JSON.parse(raw.toString('utf8'));}catch{return json(res,400,{error:'Invalid Stripe event payload.'});}
    if(!event?.id||typeof event.type!=='string')return json(res,400,{error:'Stripe event is missing its identifier or type.'});
    const object=event.data?.object||{},workspaceId=object.metadata?.workspaceId||object.subscription_details?.metadata?.workspaceId;
    await db.transaction(async tx=>{
      const inserted=await tx.prepare('INSERT INTO stripe_webhook_events(id,event_type,created_at) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING').run(event.id,event.type,now());
      if(!inserted.changes||!workspaceId||!['checkout.session.completed','customer.subscription.created','customer.subscription.updated','customer.subscription.deleted'].includes(event.type))return;
      const status=event.type==='customer.subscription.deleted'?'canceled':(object.object==='checkout.session'?(object.payment_status==='paid'?'active':'incomplete'):(object.status||'active'));
      const plan=object.metadata?.plan||object.subscription_details?.metadata?.plan||'business',customer=typeof object.customer==='string'?object.customer:null,sub=typeof object.subscription==='string'?object.subscription:(typeof object.id==='string'&&object.object==='subscription'?object.id:null);
      await tx.prepare(`UPDATE subscriptions SET plan=?,status=?,provider='stripe',provider_customer_id=COALESCE(?,provider_customer_id),provider_subscription_id=COALESCE(?,provider_subscription_id),period_ends_at=?,updated_at=? WHERE workspace_id=?`)
        .run(plan,status,customer,sub,object.current_period_end?new Date(object.current_period_end*1000).toISOString():null,now(),workspaceId);
    });
    return json(res,200,{received:true});
  }

  const session=await requireSession(req,res); if(!session) return;
  const workspaceId=session.workspace_id, userId=session.user_id;
  if(path==='/api/workspace' && req.method==='GET') {
    const workspace=await db.prepare('SELECT id,name,country,address_json AS address FROM workspaces WHERE id=?').get(workspaceId);
    return json(res,200,{...workspace,address:JSON.parse(workspace.address),role:session.role});
  }
  if(path==='/api/workspace/profile' && req.method==='PUT') {
    if(session.role!=='owner'&&session.role!=='admin')return json(res,403,{error:'Workspace owner or admin required.'});
    const {data}=await body(req,32_000),name=String(data.name||'').trim();
    if(name.length<2)return json(res,400,{error:'Enter the legal business name.'});
    const address={street:String(data.street||'').trim(),postalCode:String(data.postalCode||'').trim(),city:String(data.city||'').trim(),country:countryCode(data.country),email:String(data.email||'').trim(),contactName:String(data.contactName||'').trim(),telephone:String(data.telephone||'').trim(),vatId:String(data.vatId||'').trim(),taxId:String(data.taxId||'').trim(),electronicAddress:String(data.electronicAddress||'').trim(),electronicAddressScheme:String(data.electronicAddressScheme||'').trim(),iban:String(data.iban||'').replace(/\s/g,'')};
    await db.prepare('UPDATE workspaces SET name=?,country=?,address_json=? WHERE id=?').run(name,address.country,JSON.stringify(address),workspaceId);
    await appendAudit({workspaceId,actorId:userId,eventType:'workspace.profile.updated',subjectId:workspaceId});
    return json(res,200,{id:workspaceId,name,address});
  }
  if(path==='/api/settings/smtp' && req.method==='GET') {
    if(session.role!=='owner'&&session.role!=='admin')return json(res,403,{error:'Workspace owner or admin required.'});
    const item=await db.prepare('SELECT host,port,username,sender,tls_mode AS tlsMode,password_ciphertext FROM smtp_settings WHERE workspace_id=?').get(workspaceId);
    return json(res,200,{configured:Boolean(item),host:item?.host||'',port:item?.port||587,username:item?.username||'',sender:item?.sender||'',tlsMode:item?.tlsMode||'starttls',passwordSaved:Boolean(item?.password_ciphertext)});
  }
  if(path==='/api/settings/smtp' && req.method==='PUT') {
    if(session.role!=='owner'&&session.role!=='admin')return json(res,403,{error:'Workspace owner or admin required.'});
    const {data}=await body(req,16_000),host=String(data.host||'').trim(),port=Number(data.port||587),username=String(data.username||'').trim(),sender=String(data.sender||'').trim(),password=String(data.password||''),tlsMode=String(data.tlsMode||'starttls');
    if(!/^(?=.{1,253}$)[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host))return json(res,400,{error:'Enter a valid SMTP host name.'});
    if(!Number.isInteger(port)||port<1||port>65535)return json(res,400,{error:'SMTP port must be between 1 and 65535.'});
    if(!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(sender))return json(res,400,{error:'Enter a valid sender email address.'});
    if(!['starttls','ssl'].includes(tlsMode))return json(res,400,{error:'Choose STARTTLS or implicit SSL/TLS.'});
    if(username.length>300||password.length>2000)return json(res,400,{error:'SMTP credentials are too long.'});
    const existing=await db.prepare('SELECT username,password_ciphertext FROM smtp_settings WHERE workspace_id=?').get(workspaceId);
    if(username&&(!existing?.password_ciphertext||existing.username!==username)&&!password)return json(res,400,{error:'Enter the SMTP password for this username.'});
    let passwordCiphertext=existing?.password_ciphertext||'';
    if(password)try{passwordCiphertext=encryptSecret(password);}catch(error){return json(res,error.status||503,{error:error.message});}
    await db.prepare(`INSERT INTO smtp_settings(workspace_id,host,port,username,password_ciphertext,sender,tls_mode,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET host=excluded.host,port=excluded.port,username=excluded.username,password_ciphertext=excluded.password_ciphertext,sender=excluded.sender,tls_mode=excluded.tls_mode,updated_at=excluded.updated_at`)
      .run(workspaceId,host,port,username,passwordCiphertext,sender,tlsMode,now());
    await appendAudit({workspaceId,actorId:userId,eventType:'workspace.smtp.updated',subjectId:workspaceId,details:{host,port,tlsMode,usernameSet:Boolean(username)}});
    return json(res,200,{configured:true,host,port,username,sender,tlsMode,passwordSaved:Boolean(passwordCiphertext)});
  }
  if(path==='/api/settings/integrations' && req.method==='GET') {
    if(session.role!=='owner'&&session.role!=='admin')return json(res,403,{error:'Workspace owner or admin required.'});
    const smtp=await db.prepare('SELECT host,port,username,sender,tls_mode AS tlsMode,password_ciphertext FROM smtp_settings WHERE workspace_id=?').get(workspaceId);
    const validator=await getValidatorStatus(),mustang=getMustangStatus();
    return json(res,200,{
      validator:{configured:validator.configured,running:validator.running,engine:validator.engine,ruleset:validator.ruleset},
      zugferd:{configured:mustang.configured,engine:mustang.engine},
      email:{configured:Boolean(smtp?.host&&smtp?.sender&&(!smtp.username||smtp.password_ciphertext)),host:smtp?.host||'',port:smtp?.port||null,tlsMode:smtp?.tlsMode||'',passwordSaved:Boolean(smtp?.password_ciphertext)},
      peppol:{configured:false,supported:false},apiEdi:{configured:false,supported:false},
      billing:{configured:Boolean(process.env.STRIPE_SECRET_KEY&&process.env.STRIPE_WEBHOOK_SECRET&&['BUSINESS_MONTH','BUSINESS_YEAR','SCALE_MONTH','SCALE_YEAR'].every(key=>process.env[`STRIPE_PRICE_${key}`]))},
      archive:{storage:'temporary downloads; legacy records may remain',retentionMinutes:Math.max(5,Math.min(24*60,Number(process.env.LEDGERLY_DOWNLOAD_TTL_MINUTES)||60)),immutableObjectStorage:false}
    });
  }
  if(path==='/api/customers' && req.method==='GET') {
    const items=(await db.prepare(`SELECT id,name,email,customer_number AS customerNumber,country,street,postal_code AS postalCode,city,endpoint,endpoint_scheme AS endpointScheme,vat_id AS vatId,tax_id AS taxId
      FROM customers WHERE workspace_id=? ORDER BY LOWER(name)`).all(workspaceId)).map(item=>({...item,key:item.id}));
    return json(res,200,{items});
  }
  if(path==='/api/customers' && req.method==='POST') {
    const {data}=await body(req,32_000),name=String(data.name||'').trim();
    if(name.length<2)return json(res,400,{error:'Enter the customer legal name.'});
    const record={id:id(),workspace_id:workspaceId,name,email:String(data.email||'').trim(),customer_number:String(data.customerNumber||data.customerId||'').trim(),country:countryCode(data.country),street:String(data.street||'').trim(),postal_code:String(data.postalCode||data.postal||'').trim(),city:String(data.city||'').trim(),endpoint:String(data.endpoint||'').trim(),endpoint_scheme:String(data.endpointScheme||'').trim(),vat_id:String(data.vatId||'').trim(),tax_id:String(data.taxId||'').trim(),created_at:now(),updated_at:now()};
    try{await db.prepare('INSERT INTO customers(id,workspace_id,name,email,customer_number,country,street,postal_code,city,endpoint,endpoint_scheme,vat_id,tax_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(record));}
    catch(error){if(error.code==='23505'||/UNIQUE constraint failed|duplicate key value/i.test(error.message))return json(res,409,{error:'That customer number is already used in this workspace.'});throw error;}
    await appendAudit({workspaceId,actorId:userId,eventType:'customer.created',subjectId:record.id,details:{name}});
    return json(res,201,{id:record.id,key:record.id,name,email:record.email,customerNumber:record.customer_number,country:record.country,street:record.street,postalCode:record.postal_code,city:record.city,endpoint:record.endpoint,endpointScheme:record.endpoint_scheme,vatId:record.vat_id,taxId:record.tax_id});
  }
  const customerMatch=path.match(/^\/api\/customers\/([0-9a-f-]+)$/i);
  if(customerMatch&&req.method==='PUT') {
    const {data}=await body(req,32_000),name=String(data.name||'').trim();if(name.length<2)return json(res,400,{error:'Enter the customer legal name.'});
    const changed=await db.prepare(`UPDATE customers SET name=?,email=?,customer_number=?,country=?,street=?,postal_code=?,city=?,endpoint=?,endpoint_scheme=?,vat_id=?,tax_id=?,updated_at=? WHERE workspace_id=? AND id=?`).run(name,String(data.email||'').trim(),String(data.customerNumber||data.customerId||'').trim(),countryCode(data.country),String(data.street||'').trim(),String(data.postalCode||data.postal||'').trim(),String(data.city||'').trim(),String(data.endpoint||'').trim(),String(data.endpointScheme||'').trim(),String(data.vatId||'').trim(),String(data.taxId||'').trim(),now(),workspaceId,customerMatch[1]);
    if(!changed.changes)return json(res,404,{error:'Customer not found in this workspace.'});
    await appendAudit({workspaceId,actorId:userId,eventType:'customer.updated',subjectId:customerMatch[1],details:{name}});
    return json(res,200,{id:customerMatch[1],key:customerMatch[1],...data,name});
  }
  if(path==='/api/subscription' && req.method==='GET') {
    const subscription=await db.prepare('SELECT plan,status,billing_interval AS interval,period_ends_at AS periodEndsAt,provider FROM subscriptions WHERE workspace_id=?').get(workspaceId);
    const monthStart=new Date();monthStart.setUTCDate(1);monthStart.setUTCHours(0,0,0,0);
    const invoiceCount=Number((await db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE workspace_id=? AND created_at>=?').get(workspaceId,monthStart.toISOString())).count);
    const archiveBytes=Number((await db.prepare('SELECT COALESCE(SUM(length(payload)),0) AS bytes FROM archive_records WHERE workspace_id=?').get(workspaceId)).bytes);
    return json(res,200,{...subscription,usage:{invoicesThisMonth:invoiceCount,archiveBytes}});
  }
  if(path==='/api/subscription/checkout' && req.method==='POST') {
    if(session.role!=='owner'&&session.role!=='admin') return json(res,403,{error:'Workspace owner or admin required.'});
    const {data}=await body(req,8000), plan=String(data.plan || '').toLowerCase(), interval=data.interval==='year'?'year':'month';
    if(!['business','scale'].includes(plan)) return json(res,400,{error:'Select Business or Scale.'});
    const checkout=await stripeCheckout(workspaceId,session.email,plan,interval);
    return json(res,200,{url:checkout.url});
  }
  if(path==='/api/subscription/portal' && req.method==='POST') {
    if(session.role!=='owner'&&session.role!=='admin') return json(res,403,{error:'Workspace owner or admin required.'});
    const subscription=await db.prepare('SELECT provider_customer_id FROM subscriptions WHERE workspace_id=?').get(workspaceId);
    if(!process.env.STRIPE_SECRET_KEY || !subscription?.provider_customer_id) return json(res,503,{error:'No active Stripe billing profile is configured for this workspace.'});
    const params=new URLSearchParams({customer:subscription.provider_customer_id,return_url:`${allowedOrigin}/billing.html`});
    const response=await fetch('https://api.stripe.com/v1/billing_portal/sessions',{method:'POST',headers:{authorization:`Bearer ${process.env.STRIPE_SECRET_KEY}`,'content-type':'application/x-www-form-urlencoded'},body:params});
    const result=await response.json(); if(!response.ok) return json(res,502,{error:result.error?.message||'Billing portal could not be opened.'});
    return json(res,200,{url:result.url});
  }
  if(path==='/api/invoices' && req.method==='GET') {
    const direction=url.searchParams.get('direction');
    if(direction==='incoming'){
      const rows=await db.prepare(`SELECT t.id AS temporaryDocumentId,t.invoice_id AS id,t.workspace_id,t.document_number AS documentNumber,t.filename,t.format,t.outcome AS validationOutcome,t.payload_sha256 AS sha256,t.expires_at AS expiresAt,t.created_at AS createdAt,t.findings_json AS findings,i.data_json AS data
        FROM temporary_documents t LEFT JOIN invoices i ON i.id=t.invoice_id WHERE t.workspace_id=? AND t.direction='incoming' ORDER BY t.created_at DESC LIMIT 200`).all(workspaceId);
      return json(res,200,{items:rows.map(row=>({id:row.id||row.temporaryDocumentId,temporaryDocumentId:row.temporaryDocumentId,documentNumber:row.documentNumber,filename:row.filename,direction:'incoming',format:row.format,createdAt:row.createdAt,expiresAt:row.expiresAt,sha256:row.sha256,data:{...(row.data?JSON.parse(row.data):{}),validationOutcome:row.validationOutcome,format:row.format,filename:row.filename,findings:JSON.parse(row.findings)}}))});
    }
    const rows=direction==='incoming'||direction==='outgoing'?await db.prepare('SELECT id,document_number AS documentNumber,direction,format,created_at AS createdAt FROM invoices WHERE workspace_id=? AND direction=? ORDER BY created_at DESC LIMIT 200').all(workspaceId,direction):await db.prepare('SELECT id,document_number AS documentNumber,direction,format,created_at AS createdAt FROM invoices WHERE workspace_id=? ORDER BY created_at DESC LIMIT 200').all(workspaceId);
    return json(res,200,{items:rows.map(row=>({...row,data:{status:row.direction==='outgoing'?'draft':'needs_review'}}))});
  }
  if(path==='/api/artifacts'&&req.method==='GET'){
    const items=await db.prepare(`SELECT a.id,a.invoice_id AS invoiceId,i.document_number AS documentNumber,a.format,a.filename,a.mime_type AS mimeType,a.payload_sha256 AS sha256,a.validation_outcome AS validationOutcome,a.created_at AS createdAt
      FROM invoice_artifacts a JOIN invoices i ON i.id=a.invoice_id WHERE a.workspace_id=? ORDER BY a.created_at DESC LIMIT 200`).all(workspaceId);
    return json(res,200,{items});
  }
  if(path==='/api/deliveries'&&req.method==='GET'){
    const items=await db.prepare(`SELECT d.id,d.artifact_id AS artifactId,i.document_number AS documentNumber,d.channel,d.recipient,d.status,d.provider_reference AS providerReference,d.error,d.created_at AS createdAt,d.completed_at AS completedAt
      FROM delivery_jobs d JOIN invoice_artifacts a ON a.id=d.artifact_id JOIN invoices i ON i.id=a.invoice_id WHERE d.workspace_id=? ORDER BY d.created_at DESC LIMIT 200`).all(workspaceId);
    return json(res,200,{items});
  }
  if(path==='/api/exports'&&req.method==='GET'){
    const items=await db.prepare('SELECT id,format,filename,row_count AS rowCount,created_at AS createdAt FROM export_jobs WHERE workspace_id=? ORDER BY created_at DESC LIMIT 100').all(workspaceId);
    return json(res,200,{items});
  }
  if(path==='/api/invoices' && req.method==='POST') {
    const {data}=await body(req,1_000_000), number=String(data.documentNumber || '').trim();
    if(!number) return json(res,400,{error:'Invoice number is required.'});
    const sub=await db.prepare('SELECT plan,status FROM subscriptions WHERE workspace_id=?').get(workspaceId);
    const monthStart=new Date();monthStart.setUTCDate(1);monthStart.setUTCHours(0,0,0,0);
    const used=Number((await db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE workspace_id=? AND created_at>=?').get(workspaceId,monthStart.toISOString())).count);
    if(!['active','trialing'].includes(sub?.status))return json(res,402,{error:'Invoice creation is paused for this subscription. Review billing to continue.'});
    if(sub.plan==='starter'&&used>=10)return json(res,402,{error:'Starter includes 10 invoices per month. Choose a paid plan to create more.'});
    const direction=data.direction==='incoming'?'incoming':'outgoing';
    if(direction==='incoming')return json(res,400,{error:'Incoming invoices are created through the upload and validation workflow.'});
    const record={id:id(),workspace_id:workspaceId,document_number:number,direction,format:String(data.format||'XRechnung'),data_json:JSON.stringify({status:'draft'}),created_at:now()};
    try { await db.prepare('INSERT INTO invoices(id,workspace_id,document_number,direction,format,data_json,created_at) VALUES(?,?,?,?,?,?,?)').run(record.id,record.workspace_id,record.document_number,record.direction,record.format,record.data_json,record.created_at); }
    catch(error){ if(error.code==='SQLITE_CONSTRAINT_UNIQUE'||error.code==='23505'||/UNIQUE constraint failed|duplicate key value/i.test(error.message)) return json(res,409,{error:'That invoice number already exists in this workspace.'}); throw error; }
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.created',subjectId:record.id,details:{documentNumber:number,direction:record.direction}});
    return json(res,201,{id:record.id,documentNumber:number,direction:record.direction,createdAt:record.created_at});
  }
  if(path==='/api/inbound' && req.method==='POST') {
    const {data}=await body(req,16_000_000),filename=safeName(data.filename),mimeType=String(data.mimeType||'').toLowerCase(),bytes=Buffer.from(String(data.payloadBase64||''),'base64');
    if(!bytes.length||bytes.length>10*1024*1024)return json(res,413,{error:'Choose a non-empty invoice file up to 10 MB.'});
    const digest=createHash('sha256').update(bytes).digest('hex');
    let xml,invoice,validation,structured=true,parseIssues=[];
    if(/\.pdf$/i.test(filename)||mimeType==='application/pdf'){
      if(bytes.subarray(0,5).toString()!=='%PDF-')return json(res,400,{error:'The uploaded PDF signature is invalid.'});
      try {
        xml=await extractCiiFromPdf(bytes);
        const parsed=await parseInvoiceXml(xml);invoice=parsed.invoice;parseIssues=parsed.issues;
        const [mustang,koSit]=await Promise.all([validateZugferdFile(bytes,filename),validateXml(xml,'cii')]);
        const outcome=mustang.outcome==='accepted'&&koSit.outcome==='accepted'?'accepted':mustang.outcome==='unavailable'||koSit.outcome==='unavailable'?'unavailable':'rejected';
        validation={outcome,format:'zugferd-pdf',ruleset:`${koSit.ruleset||'KoSIT'} · ${mustang.ruleset||'Mustang'}`,report:JSON.stringify({mustang:mustang.report,koSit:koSit.report}),message:`ZUGFeRD package: ${mustang.message} Structured XML: ${koSit.message}`};
      } catch(error) {
        if(error.status===413||error.status===400)throw error;
        const ocr=await extractOrdinaryPdfCandidates(bytes);structured=false;
        invoice={invoiceNumber:ocr.candidates.invoiceNumber,issueDate:ocr.candidates.issueDate,currency:ocr.candidates.currency,totalAmount:ocr.candidates.totalAmount,grossTotal:ocr.candidates.grossTotal,netTotal:ocr.candidates.netTotal,taxTotal:ocr.candidates.taxTotal,taxRate:ocr.candidates.taxRate,seller:{name:ocr.candidates.sellerName,vatId:ocr.candidates.sellerVatId},buyer:{name:ocr.candidates.buyerName},lines:ocr.candidates.lineItems||[],format:'ordinary-pdf',extractionConfidence:'unverified-candidate'};
        parseIssues=[{field:'structuredInvoice',message:'No embedded UBL/CII invoice was found. OCR produced review candidates only; no structured invoice was created.'}];
        validation={outcome:'not-validated',format:'ordinary-pdf',ruleset:null,report:null,message:'Ordinary PDF text was extracted for review. It has no embedded structured invoice, so EN 16931/KoSIT XML validation cannot be performed.'};
      }
    } else if(/\.xml$/i.test(filename)||mimeType.includes('xml')) {
      xml=bytes.toString('utf8');const parsed=await parseInvoiceXml(xml);invoice=parsed.invoice;parseIssues=parsed.issues;validation=await validateXml(xml);
    }
    else return json(res,415,{error:'Import currently supports UBL/CII XML and ZUGFeRD PDF/A-3 invoices.'});
    const documentNumber=String(invoice.invoiceNumber||filename).slice(0,180),validationId=id(),temporaryDocumentId=id();
    const duplicateFile=Boolean(await db.prepare('SELECT id FROM temporary_documents WHERE workspace_id=? AND payload_sha256=? LIMIT 1').get(workspaceId,digest));
    const duplicateNumber=Boolean(documentNumber!==filename&&await db.prepare("SELECT id FROM invoices WHERE workspace_id=? AND direction='incoming' AND document_number=? LIMIT 1").get(workspaceId,documentNumber));
    const quality=assessInvoiceQuality(invoice,{duplicateFile,duplicateNumber,isStructured:structured});
    const findings=[...quality.findings,...parseIssues.map(issue=>({severity:'error',code:'extraction-incomplete',message:issue.message}))];
    const validationIdResult=validation.outcome==='not-validated'?'not-validated':validation.outcome;
    await db.prepare('INSERT INTO validation_runs(id,workspace_id,filename,format,outcome,ruleset,report,created_at) VALUES(?,?,?,?,?,?,?,?)').run(validationId,workspaceId,filename,invoice.format,validation.outcome,validation.ruleset||null,compactReport(validation.report),now());
    const storedInvoice={direction:'incoming',status:validation.outcome==='accepted'&&!findings.some(f=>f.severity==='error')?'validated':'needs_review',validationOutcome:validationIdResult,format:invoice.format};
    const existing=await db.prepare("SELECT id FROM invoices WHERE workspace_id=? AND document_number=? AND direction='incoming'").get(workspaceId,documentNumber);
    const invoiceId=existing?.id||id();
    if(!existing)await db.prepare('INSERT INTO invoices(id,workspace_id,document_number,direction,format,data_json,created_at) VALUES(?,?,?,?,?,?,?)').run(invoiceId,workspaceId,documentNumber,'incoming',invoice.format,JSON.stringify(storedInvoice),now());
    const extension=/\.pdf$/i.test(filename)?'pdf':'xml',temp=await writeTemporaryDocument(bytes,extension);
    await db.prepare(`INSERT INTO temporary_documents(id,workspace_id,validation_id,invoice_id,direction,document_number,filename,mime_type,format,outcome,payload_sha256,temp_path,expires_at,created_at,findings_json,duplicate_number,duplicate_file)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(temporaryDocumentId,workspaceId,validationId,invoiceId,'incoming',documentNumber,filename,/\.pdf$/i.test(filename)?'application/pdf':'application/xml',invoice.format,validation.outcome,digest,temp.path,temp.expiresAt,now(),JSON.stringify(findings),duplicateNumber?1:0,duplicateFile?1:0);
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.processed',subjectId:temporaryDocumentId,details:{format:invoice.format,outcome:validation.outcome,digest,temporary:true,expiresAt:temp.expiresAt}});
    return json(res,201,{invoiceId,temporaryDocumentId,expiresAt:temp.expiresAt,filename,sha256:digest,invoice:{...invoice,direction:'incoming',validationOutcome:validation.outcome,validationRuleset:validation.ruleset,status:storedInvoice.status},parseIssues,findings,summary:quality.summary,validation,duplicate:{number:duplicateNumber,file:duplicateFile},downloads:{original:`/api/inbound/${temporaryDocumentId}/original`,report:`/api/inbound/${temporaryDocumentId}/report`},retention:'Temporary processing file; download and keep your own copy.'});
  }
  const inboundMatch=path.match(/^\/api\/inbound\/([0-9a-f-]+)\/(original|report)$/i);
  if(inboundMatch&&req.method==='GET'){
    const item=await db.prepare('SELECT * FROM temporary_documents WHERE workspace_id=? AND id=? AND direction=\'incoming\'').get(workspaceId,inboundMatch[1]);
    if(!item)return json(res,404,{error:'Processed invoice not found in this workspace.'});
    if(inboundMatch[2]==='report'){
      const validation=await db.prepare('SELECT outcome,ruleset,report,created_at AS createdAt FROM validation_runs WHERE workspace_id=? AND id=?').get(workspaceId,item.validation_id);
      return json(res,200,{filename:item.filename,format:item.format,outcome:item.outcome,sha256:item.payload_sha256,expiresAt:item.expires_at,findings:JSON.parse(item.findings_json),validation,duplicate:{number:Boolean(item.duplicate_number),file:Boolean(item.duplicate_file)},legalNotice:'Technical results support review; they do not establish legal validity or prove fraud.'});
    }
    const original=await readTemporaryDocument(item.temp_path,item.expires_at);
    if(createHash('sha256').update(original).digest('hex')!==item.payload_sha256)return json(res,409,{error:'Temporary original integrity check failed.'});
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.temporary-original.downloaded',subjectId:item.id,details:{sha256:item.payload_sha256}});
    res.writeHead(200,{'content-type':item.mime_type,'content-length':original.length,'content-disposition':`attachment; filename="${safeName(item.filename)}"`,'x-content-sha256':item.payload_sha256,'cache-control':'no-store'});return res.end(original);
  }
  const invoiceMatch=path.match(/^\/api\/invoices\/([0-9a-f-]+)$/i);
  if(invoiceMatch && req.method==='PUT') {
    const {data}=await body(req,1_000_000),number=String(data.documentNumber || '').trim();
    if(!number)return json(res,400,{error:'Invoice number is required.'});
    const existing=await db.prepare('SELECT id FROM invoices WHERE workspace_id=? AND id=?').get(workspaceId,invoiceMatch[1]);
    if(!existing)return json(res,404,{error:'Invoice not found in this workspace.'});
    try{await db.prepare("UPDATE invoices SET document_number=?,direction='outgoing',format=?,data_json=? WHERE workspace_id=? AND id=? AND direction='outgoing'").run(number,String(data.format||'XRechnung'),JSON.stringify({status:'draft'}),workspaceId,invoiceMatch[1]);}
    catch(error){if(error.code==='SQLITE_CONSTRAINT_UNIQUE'||error.code==='23505'||/UNIQUE constraint failed|duplicate key value/i.test(error.message))return json(res,409,{error:'That invoice number already exists in this workspace.'});throw error;}
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.updated',subjectId:invoiceMatch[1],details:{documentNumber:number}});
    return json(res,200,{id:invoiceMatch[1],documentNumber:number});
  }
  const artifactCreateMatch=path.match(/^\/api\/invoices\/([0-9a-f-]+)\/artifacts$/i);
  if(artifactCreateMatch&&req.method==='POST') {
    const invoiceRow=await db.prepare("SELECT * FROM invoices WHERE workspace_id=? AND id=? AND direction='outgoing'").get(workspaceId,artifactCreateMatch[1]);
    if(!invoiceRow)return json(res,404,{error:'Outgoing draft invoice not found in this workspace.'});
    const {data}=await body(req,16_000_000),draft=data.invoice;
    if(!draft||typeof draft!=='object'||Array.isArray(draft))return json(res,400,{error:'The current browser draft is required to generate an invoice. Draft contents are not stored online.'});
    const workspace=await db.prepare('SELECT name,address_json FROM workspaces WHERE id=?').get(workspaceId),profile=JSON.parse(workspace.address_json||'{}');
    let buyer=draft.buyer||null;
    if(!buyer&&draft.customerId){buyer=await db.prepare('SELECT name,email,customer_number AS customerNumber,country,street,postal_code AS postalCode,city,endpoint,endpoint_scheme AS endpointScheme,vat_id AS vatId,tax_id AS taxId FROM customers WHERE workspace_id=? AND id=?').get(workspaceId,draft.customerId);}
    const seller={name:profile.legalName||workspace.name,street:profile.street,postalCode:profile.postalCode,city:profile.city,country:profile.country||'DE',email:profile.email,contactName:profile.contactName,telephone:profile.telephone,vatId:profile.vatId,endpoint:profile.electronicAddress,endpointScheme:profile.electronicAddressScheme,iban:profile.iban};
    const invoice=buildInvoiceModel({...draft,documentNumber:invoiceRow.document_number,buyerReference:draft.buyerReference},seller,buyer||{});
    const format=String(data.format||'xrechnung-ubl');let payload,filename,mimeType,validation;
    if(format==='xrechnung-ubl'){
      const xml=generateXRechnungUbl(invoice);payload=Buffer.from(xml);filename=`${safeName(invoice.invoiceNumber)}.xml`;mimeType='application/xml';validation=await validateXml(xml,'xrechnung-ubl');
    } else if(format==='invoice-pdf'){
      payload=await generateInvoicePdf(invoice);filename=`${safeName(invoice.invoiceNumber)}.pdf`;mimeType='application/pdf';validation={outcome:'not-validated',format:'human-readable-pdf',ruleset:null,report:null,message:'Human-readable invoice PDF generated. This PDF alone is not a structured XRechnung or ZUGFeRD e-invoice and has not been technically validated.'};
    } else if(format==='zugferd-pdf'){
      const xml=generateCiiInvoice(invoice);let basePdf=Buffer.from(String(data.basePdfBase64||''),'base64');
      if(basePdf.length>10*1024*1024)return json(res,413,{error:'The human-readable PDF source must be 10 MB or smaller.'});
      if(!basePdf.length)basePdf=await generateInvoicePdf(invoice);
      payload=await combineZugferdPdf({basePdf,xml});filename=`${safeName(invoice.invoiceNumber)}.pdf`;mimeType='application/pdf';
      const [mustang,koSit]=await Promise.all([validateZugferdFile(payload,filename),validateXml(xml,'cii')]);
      const outcome=mustang.outcome==='accepted'&&koSit.outcome==='accepted'?'accepted':mustang.outcome==='unavailable'||koSit.outcome==='unavailable'?'unavailable':'rejected';
      validation={outcome,format:'zugferd-pdf',ruleset:`${koSit.ruleset||'KoSIT'} · ${mustang.ruleset||'Mustang'}`,report:JSON.stringify({mustang:mustang.report,koSit:koSit.report}),message:`PDF/A-3 package: ${mustang.message} Structured XML: ${koSit.message}`};
    } else return json(res,400,{error:'Choose human-readable PDF, XRechnung UBL, or ZUGFeRD PDF/A-3.'});
    const validationId=id();
    await db.prepare('INSERT INTO validation_runs(id,workspace_id,filename,format,outcome,ruleset,report,created_at) VALUES(?,?,?,?,?,?,?,?)').run(validationId,workspaceId,filename,format,validation.outcome,validation.ruleset||null,compactReport(validation.report),now());
    const artifactId=id(),digest=createHash('sha256').update(payload).digest('hex'),temp=await writeTemporaryDocument(payload,mimeType==='application/pdf'?'pdf':'xml');
    await db.prepare('INSERT INTO invoice_artifacts(id,workspace_id,invoice_id,format,filename,mime_type,payload,payload_sha256,validation_id,validation_outcome,created_at,temp_path,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(artifactId,workspaceId,invoiceRow.id,format,filename,mimeType,Buffer.alloc(0),digest,validationId,validation.outcome,now(),temp.path,temp.expiresAt);
    await db.prepare(`INSERT INTO temporary_documents(id,workspace_id,validation_id,invoice_id,direction,document_number,filename,mime_type,format,outcome,payload_sha256,temp_path,expires_at,created_at,findings_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id(),workspaceId,validationId,invoiceRow.id,'outgoing',invoice.invoiceNumber,filename,mimeType,format,validation.outcome,digest,temp.path,temp.expiresAt,now(),'[]');
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.artifact.generated',subjectId:artifactId,details:{invoiceId:invoiceRow.id,format,outcome:validation.outcome,digest,temporary:true,expiresAt:temp.expiresAt}});
    return json(res,201,{artifactId,filename,format,mimeType,sha256:digest,expiresAt:temp.expiresAt,retention:'Temporary download; download and keep your own copy.',validation,deliveryAllowed:validation.outcome==='accepted'});
  }
  const artifactDownloadMatch=path.match(/^\/api\/artifacts\/([0-9a-f-]+)\/download$/i);
  if(artifactDownloadMatch&&req.method==='GET'){
    const artifact=await db.prepare('SELECT * FROM invoice_artifacts WHERE workspace_id=? AND id=?').get(workspaceId,artifactDownloadMatch[1]);if(!artifact)return json(res,404,{error:'Invoice artifact not found.'});
    const payload=await readTemporaryDocument(artifact.temp_path,artifact.expires_at);
    if(createHash('sha256').update(payload).digest('hex')!==artifact.payload_sha256)return json(res,409,{error:'Artifact integrity check failed.'});
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.artifact.downloaded',subjectId:artifact.id,details:{filename:artifact.filename,sha256:artifact.payload_sha256}});
    res.writeHead(200,{'content-type':artifact.mime_type,'content-length':payload.length,'content-disposition':`attachment; filename="${safeName(artifact.filename)}"`,'x-content-sha256':artifact.payload_sha256,'cache-control':'no-store'});return res.end(payload);
  }
  if(path==='/api/deliveries'&&req.method==='POST'){
    const {data}=await body(req,200_000),channel=String(data.channel||'email').toLowerCase(),recipient=String(data.recipient||'').trim();
    if(channel!=='email')return json(res,503,{error:`${channel} delivery adapter is not configured. Email is the first live channel.`});
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))return json(res,400,{error:'Enter a valid recipient email address.'});
    const artifact=await db.prepare('SELECT * FROM invoice_artifacts WHERE workspace_id=? AND id=?').get(workspaceId,String(data.artifactId||''));
    if(!artifact)return json(res,404,{error:'Generated invoice artifact not found.'});
    if(artifact.validation_outcome!=='accepted')return json(res,409,{error:'Delivery is blocked until the artifact passes its configured official validation rules.'});
    const deliveryId=id(),created=now();await db.prepare('INSERT INTO delivery_jobs(id,workspace_id,artifact_id,channel,recipient,status,created_at) VALUES(?,?,?,?,?,?,?)').run(deliveryId,workspaceId,artifact.id,channel,recipient,'sending',created);
    try{
      const mailConfig=await db.prepare('SELECT host,port,username,password_ciphertext AS passwordCiphertext,sender,tls_mode AS tlsMode FROM smtp_settings WHERE workspace_id=?').get(workspaceId);
      if(!mailConfig?.host||!mailConfig.sender||mailConfig.username&&!mailConfig.passwordCiphertext)throw Object.assign(new Error('This workspace has not completed its SMTP setup. Configure Delivery & SMTP in workspace Settings.'),{status:503});
      const smtp={...mailConfig,password:decryptSecret(mailConfig.passwordCiphertext)};
      const payload=await readTemporaryDocument(artifact.temp_path,artifact.expires_at);
      if(createHash('sha256').update(payload).digest('hex')!==artifact.payload_sha256)throw Object.assign(new Error('Temporary invoice artifact integrity check failed.'),{status:409});
      const sent=await sendInvoiceEmail({smtp,recipient,subject:String(data.subject||`Invoice ${artifact.filename}`).slice(0,200),body:String(data.body||'Please find the invoice attached.').slice(0,20_000),filename:artifact.filename,mimeType:artifact.mime_type,payload});
      await db.prepare("UPDATE delivery_jobs SET status='sent',provider_reference=?,completed_at=? WHERE id=? AND workspace_id=?").run(sent.messageId||null,now(),deliveryId,workspaceId);
      await appendAudit({workspaceId,actorId:userId,eventType:'invoice.email.sent',subjectId:deliveryId,details:{artifactId:artifact.id,recipient}});
      return json(res,201,{id:deliveryId,status:'sent',providerReference:sent.messageId||null});
    }catch(error){await db.prepare("UPDATE delivery_jobs SET status='failed',error=?,completed_at=? WHERE id=? AND workspace_id=?").run(String(error.message).slice(0,500),now(),deliveryId,workspaceId);throw error;}
  }
  if(path==='/api/exports/datev'&&req.method==='POST'){
    const {data}=await body(req,1_000_000),requested=Array.isArray(data.records)?data.records:[];
    if(!requested.length||requested.length>500)return json(res,422,{error:'Select up to 500 accepted outgoing invoices from this browser to create an export.'});
    const records=[];
    for(const candidate of requested){
      const row=await db.prepare("SELECT i.id,i.document_number AS documentNumber,i.direction FROM invoices i WHERE i.workspace_id=? AND i.id=? AND i.direction='outgoing' AND EXISTS(SELECT 1 FROM invoice_artifacts a WHERE a.workspace_id=i.workspace_id AND a.invoice_id=i.id AND a.validation_outcome='accepted')").get(workspaceId,String(candidate.id||''));
      if(row&&candidate.data&&typeof candidate.data==='object'&&!Array.isArray(candidate.data))records.push({...row,data:candidate.data});
    }
    if(!records.length)return json(res,422,{error:'No selected invoice has an accepted generated artifact and a local browser draft.'});
    const exportFile=buildDatevBookingExport(records,data.config||{}),created=now(),csv=Buffer.from(exportFile.payload,'utf8');
    const temp=await writeTemporaryDocument(csv,'csv');
    const digest=createHash('sha256').update(csv).digest('hex');
    await db.prepare('INSERT INTO export_jobs(id,workspace_id,format,filename,payload,row_count,created_at,temp_path,expires_at,payload_sha256) VALUES(?,?,?,?,?,?,?,?,?,?)').run(exportFile.id,workspaceId,exportFile.format,exportFile.filename,Buffer.alloc(0),exportFile.rowCount,created,temp.path,temp.expiresAt,digest);
    await appendAudit({workspaceId,actorId:userId,eventType:'accounting.datev.exported',subjectId:exportFile.id,details:{format:exportFile.format,rowCount:exportFile.rowCount}});
    return json(res,201,{id:exportFile.id,filename:exportFile.filename,format:exportFile.format,rowCount:exportFile.rowCount,createdAt:created,downloadUrl:`/api/exports/${exportFile.id}/download`});
  }
  const exportDownloadMatch=path.match(/^\/api\/exports\/([0-9a-f-]+)\/download$/i);
  if(exportDownloadMatch&&req.method==='GET'){
    const item=await db.prepare('SELECT * FROM export_jobs WHERE workspace_id=? AND id=?').get(workspaceId,exportDownloadMatch[1]);if(!item)return json(res,404,{error:'Accounting export not found.'});
    const payload=item.temp_path?await readTemporaryDocument(item.temp_path,item.expires_at):item.payload;
    if(item.payload_sha256&&createHash('sha256').update(payload).digest('hex')!==item.payload_sha256)return json(res,409,{error:'Temporary export integrity check failed.'});
    await appendAudit({workspaceId,actorId:userId,eventType:'accounting.export.downloaded',subjectId:item.id,details:{filename:item.filename}});
    res.writeHead(200,{'content-type':'text/csv; charset=utf-8','content-length':payload.length,'content-disposition':`attachment; filename="${safeName(item.filename)}"`,'cache-control':'no-store'});return res.end(payload);
  }
  if(path==='/api/validation' && req.method==='POST') {
    const {data}=await body(req,12_000_000), filename=safeName(data.filename), xml=String(data.xml || '');
    const result=await validateXml(xml,data.format || '');
    const validationId=id();
    await db.prepare('INSERT INTO validation_runs(id,workspace_id,filename,format,outcome,ruleset,report,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(validationId,workspaceId,filename,result.format,result.outcome,result.ruleset,compactReport(result.report),now());
    await appendAudit({workspaceId,actorId:userId,eventType:'invoice.validation.completed',subjectId:validationId,details:{filename,outcome:result.outcome,ruleset:result.ruleset}});
    return json(res,result.outcome==='unavailable'?503:200,{validationId,...result});
  }
  if(path==='/api/validation' && req.method==='GET') {
    const items=await db.prepare(`SELECT id,filename,format,outcome,ruleset,report,created_at AS createdAt FROM validation_runs WHERE workspace_id=? ORDER BY created_at DESC LIMIT 100`).all(workspaceId);
    return json(res,200,{items});
  }
  if(path==='/api/archive' && req.method==='GET') return json(res,200,{items:await listArchive(workspaceId,url.searchParams.get('limit'))});
  if(path==='/api/archive' && req.method==='POST') {
    return json(res,410,{error:'Permanent online invoice archiving is disabled. Download the document to your computer and keep your own backup.'});
  }
  if(path==='/api/audit/verify' && req.method==='GET') return json(res,200,await verifyArchiveChain(workspaceId));
  const downloadMatch=path.match(/^\/api\/archive\/([0-9a-f-]+)\/download$/i);
  if(downloadMatch && req.method==='GET') {
    const item=await getArchive(workspaceId,downloadMatch[1]); if(!item) return json(res,404,{error:'Archived document not found.'});
    const digest=createHash('sha256').update(item.payload).digest('hex');
    if(digest!==item.payload_sha256) return json(res,409,{error:'Archived document integrity check failed.'});
    await appendAudit({workspaceId,actorId:userId,eventType:'archive.document.downloaded',subjectId:item.id,details:{filename:item.filename,sha256:digest}});
    res.writeHead(200,{'content-type':item.mime_type,'content-length':item.payload.length,'content-disposition':`attachment; filename="${safeName(item.filename)}"`,'x-content-sha256':digest,'cache-control':'no-store'}); return res.end(item.payload);
  }
  return json(res,404,{error:'API route not found.'});
}

const app=express();
app.disable('x-powered-by');
app.set('trust proxy',process.env.TRUST_PROXY==='1'?1:false);
app.get('/healthz',async(req,res)=>{try{await db.health();json(res,200,{ok:true,service:'ledgerly-api',database:databaseKind});}catch{json(res,503,{ok:false,service:'ledgerly-api'});}});
app.use((req,res,next)=>{
  if(!req.path.startsWith('/api/'))return next();
  rateLimit(req,res,'api',300,60_000).then(allowed=>{if(allowed)next();}).catch(next);
});
app.use((req,res)=>{
  route(req,res).catch(error=>{
    console.error(`[api] ${req.method} ${new URL(req.url,'http://localhost').pathname} failed (status=${error.status||500}, code=${error.code||'internal'}).`);
    if(!res.headersSent) json(res,error.status || 500,{error:error.status?error.message:'The server could not complete the request.',...(error.details?{details:error.details}:{})});
    else res.end();
  });
});
const server=app.listen(port,process.env.API_HOST || '127.0.0.1',()=>console.log(`Ledgerly Express API listening on http://${process.env.API_HOST || '127.0.0.1'}:${port}`));
const tempCleanupTimer=setInterval(()=>cleanupTemporaryDocuments().catch(error=>console.error('[temp-cleanup]',error.message)),5*60_000);
tempCleanupTimer.unref();
const rateLimitCleanupTimer=setInterval(()=>{
  const cutoff=Date.now()-30*60_000;for(const[key,bucket]of limits)if(bucket.start<cutoff)limits.delete(key);
  if(databaseKind==='postgres')db.prepare('DELETE FROM rate_limit_buckets WHERE expires_at<=?').run(Date.now()).catch(error=>console.error('[rate-limit-cleanup] failed:',error.code||'database-error'));
},10*60_000);rateLimitCleanupTimer.unref();
cleanupTemporaryDocuments().catch(error=>console.error('[temp-cleanup]',error.message));
const pruneOperationalData=async()=>{const timestamp=now(),eventCutoff=new Date(Date.now()-180*24*60*60_000).toISOString();try{await db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(timestamp);await db.prepare('DELETE FROM stripe_webhook_events WHERE created_at<?').run(eventCutoff);await db.prepare('DELETE FROM rate_limit_buckets WHERE expires_at<=?').run(Date.now());}catch(error){console.error('[maintenance] operational data cleanup failed:',error.code||'database-error');}};
const maintenanceTimer=setInterval(pruneOperationalData,24*60*60_000);maintenanceTimer.unref();
pruneOperationalData();
let backupStartupTimer=null,backupInterval=null;
if(process.env.BACKUP_S3_BUCKET&&process.env.BACKUP_ENCRYPTION_PASSWORD){
  const runBackup=()=>backupDatabase().then(result=>console.log(`[backup] encrypted snapshot verified: ${result.key} (${result.bytes} bytes)`)).catch(error=>console.error('[backup] database snapshot failed:',error.message));
  backupStartupTimer=setTimeout(runBackup,60_000);backupStartupTimer.unref();
  backupInterval=setInterval(runBackup,Math.max(1,Math.min(168,Number(process.env.BACKUP_INTERVAL_HOURS)||24))*60*60_000);backupInterval.unref();
}else console.warn('[backup] automatic off-site backups are disabled until BACKUP_S3_BUCKET and BACKUP_ENCRYPTION_PASSWORD are set.');
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{clearInterval(tempCleanupTimer);clearInterval(rateLimitCleanupTimer);clearInterval(maintenanceTimer);if(backupStartupTimer)clearTimeout(backupStartupTimer);if(backupInterval)clearInterval(backupInterval);server.close(async()=>{await db.close();process.exit(0);});});
