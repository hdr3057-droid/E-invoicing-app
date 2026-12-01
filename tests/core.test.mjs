import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInvoiceModel, generateCiiInvoice, generateXRechnungUbl } from '../backend/workflows/model.mjs';
import { generateInvoicePdf } from '../backend/workflows/pdf.mjs';
import { assessInvoiceQuality, extractOcrCandidates } from '../backend/workflows/quality.mjs';
import { readTemporaryDocument, writeTemporaryDocument } from '../backend/workflows/temp-files.mjs';
import { decryptBackupFile, encryptBackupFile } from '../backend/backup.mjs';
import { validateXml } from '../backend/validator.mjs';
import { combineZugferdPdf, extractCiiFromPdf, getMustangStatus, validateZugferdFile } from '../backend/workflows/mustang.mjs';

const seller={name:'Ledgerly Test GmbH',street:'Teststrasse 1',postalCode:'10115',city:'Berlin',country:'DE',contactName:'Invoice Desk',telephone:'+49 30 12345678',iban:'DE89370400440532013000',vatId:'DE123456789',endpoint:'DE123456789',endpointScheme:'9930'};
const buyer={name:'Buyer GmbH',street:'Musterstrasse 2',postalCode:'20095',city:'Hamburg',country:'DE',endpoint:'DE987654321',endpointScheme:'9930'};
function model(overrides={}){return buildInvoiceModel({documentNumber:'TEST-2026-001',issueDate:'2026-11-29',deliveryDate:'2026-11-29',dueDate:'2026-12-29',buyerReference:'BUYER-PO-1',currency:'EUR',description:'Consulting',quantity:'2',unitPrice:'100.00',taxRate:'19',taxCategory:'S',...overrides},seller,buyer);}

test('discounts recalculate EN 16931 totals and appear in both XML syntaxes',()=>{
  const invoice=model({discountRate:'10'});
  assert.equal(invoice.netText,'180.00');assert.equal(invoice.taxText,'34.20');assert.equal(invoice.grossText,'214.20');
  assert.match(generateXRechnungUbl(invoice),/<cac:AllowanceCharge>/);
  assert.match(generateCiiInvoice(invoice),/<ram:SpecifiedTradeAllowanceCharge>/);
});

test('KoSIT accepts generated CII and rejects inconsistent totals',async t=>{
  const status=await import('../backend/validator.mjs').then(module=>module.getValidatorStatus());
  if(!status.running){t.skip('KoSIT service is not running');return;}
  const invoice=model();
  const valid=await validateXml(generateCiiInvoice(invoice),'cii');
  assert.equal(valid.outcome,'accepted',valid.message);
  const discounted=await validateXml(generateCiiInvoice(model({discountRate:'10'})),'cii');
  assert.equal(discounted.outcome,'accepted',discounted.message);
  const invalid=generateCiiInvoice(invoice).replace('<ram:GrandTotalAmount>238.00</ram:GrandTotalAmount>','<ram:GrandTotalAmount>237.00</ram:GrandTotalAmount>');
  const rejected=await validateXml(invalid,'cii');
  assert.equal(rejected.outcome,'rejected');
});

test('Mustang creates, extracts, and validates a ZUGFeRD PDF/A-3 package',async t=>{
  if(!getMustangStatus().configured){t.skip('Mustang CLI is not installed');return;}
  const invoice=model(),xml=generateCiiInvoice(invoice),basePdf=await generateInvoicePdf(invoice);
  const pdf=await combineZugferdPdf({basePdf,xml});
  assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
  const extracted=await extractCiiFromPdf(pdf);
  assert.ok(extracted.includes(invoice.invoiceNumber));
  const mustang=await validateZugferdFile(pdf,'mustang-e2e.pdf');
  assert.equal(mustang.outcome,'accepted',mustang.message);
  const status=await import('../backend/validator.mjs').then(module=>module.getValidatorStatus());
  if(status.running){const kosit=await validateXml(extracted,'cii');assert.equal(kosit.outcome,'accepted',kosit.message);}
});

test('PDF renderer returns a real PDF document',async()=>{
  const output=await generateInvoicePdf(model());
  assert.equal(output.subarray(0,5).toString(),'%PDF-');assert.ok(output.length>1000);
});

test('local invoice checks distinguish duplicates and arithmetic findings',()=>{
  const result=assessInvoiceQuality({invoiceNumber:'X-1',issueDate:'2026-11-29',currency:'EUR',seller:{name:'Seller'},buyer:{name:'Buyer'},lines:[{}],netTotal:'100.00',taxTotal:'19.00',grossTotal:'120.00'},{duplicateNumber:true,isStructured:true});
  assert.ok(result.findings.some(item=>item.code==='possible-duplicate-number'&&item.severity==='warning'));
  assert.ok(result.findings.some(item=>item.code==='total-mismatch'&&item.severity==='warning'));
});

test('OCR candidate extraction is explicitly partial and parses common German labels',()=>{
  const fields=extractOcrCandidates('Rechnungsnummer: RE-2026-07\nRechnungsdatum: 29.11.2026\nGesamtbetrag: 1.234,50 EUR\nUSt-IdNr.: DE123456789');
  assert.equal(fields.invoiceNumber,'RE-2026-07');assert.equal(fields.issueDate,'2026-11-29');assert.equal(fields.totalAmount,1234.5);assert.equal(fields.sellerVatId,'DE123456789');
});

test('temporary invoice file expires and is removed',async()=>{
  const entry=await writeTemporaryDocument(Buffer.from('<Invoice/>'),'xml',5);
  await assert.rejects(readTemporaryDocument(entry.path,new Date(Date.now()-1000).toISOString()),error=>error.status===410);
});

test('encrypted backup round-trip authenticates its contents',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'ledgerly-backup-test-'));
  const source=join(directory,'source.sqlite'),encrypted=join(directory,'backup.sqlite.enc'),restored=join(directory,'restored.sqlite');
  try{
    const data=Buffer.from('test database snapshot\0with bytes');
    await writeFile(source,data);await encryptBackupFile(source,encrypted,'TestOnly-backup-secret-longer-than-24');await decryptBackupFile(encrypted,restored,'TestOnly-backup-secret-longer-than-24');
    assert.deepEqual(await readFile(restored),data);
  }finally{await rm(directory,{recursive:true,force:true});}
});
