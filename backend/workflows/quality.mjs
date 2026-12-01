export function assessInvoiceQuality(invoice, { duplicateNumber = false, duplicateFile = false, isStructured = true } = {}) {
  const findings = [];
  const add = (severity, code, message) => findings.push({ severity, code, message });
  const required = [
    ['invoiceNumber', invoice?.invoiceNumber], ['issueDate', invoice?.issueDate], ['currency', invoice?.currency],
    ['seller name', invoice?.seller?.name], ['buyer name', invoice?.buyer?.name], ['invoice lines', invoice?.lines?.length],
  ];
  for (const [label, value] of required) if (!value) add('error', 'missing-required-data', `Could not extract ${label}. Review the original and enter this value before relying on the invoice data.`);
  if (!isStructured) add('warning', 'unstructured-pdf', 'This PDF has no embedded structured invoice data. OCR candidates require human review, and KoSIT/EN 16931 XML validation was not performed.');
  if (duplicateNumber) add('warning', 'possible-duplicate-number', 'An invoice with this supplier invoice number was previously processed in this workspace. Compare the documents before continuing.');
  if (duplicateFile) add('error', 'duplicate-file', 'The same file content was previously processed in this workspace.');

  const expectedGross = Number(invoice?.grossTotal ?? invoice?.amountDue);
  const net = Number(invoice?.netTotal);
  const tax = Number(invoice?.taxTotal);
  if (Number.isFinite(expectedGross) && Number.isFinite(net) && Number.isFinite(tax) && Math.abs(expectedGross - (net + tax)) > 0.02) {
    add('warning', 'total-mismatch', 'The extracted net, tax, and gross totals do not add up. Check rounding, allowances, and tax subtotals.');
  }
  if (invoice?.currency && invoice.currency !== 'EUR') add('info', 'non-eur-currency', `The extracted currency is ${invoice.currency}; verify the invoice's applicable currency and tax treatment.`);
  if (!findings.some(item => item.severity === 'error' || item.severity === 'warning')) add('info', 'no-local-flags', 'No additional local completeness or duplicate flags were found. This is not a legal or fraud determination.');
  return { findings, summary: { errors: findings.filter(item => item.severity === 'error').length, warnings: findings.filter(item => item.severity === 'warning').length, info: findings.filter(item => item.severity === 'info').length } };
}

export function extractOcrCandidates(text) {
  const source = String(text || '').replace(/[\t\r]+/g, ' ').replace(/ {2,}/g, ' ');
  const find = patterns => {
    for (const pattern of patterns) {
      const match = source.match(pattern);
      if (match?.[1]) return match[1].trim();
    }
    return '';
  };
  const rawDate = find([/(?:Rechnungsdatum|Ausstellungsdatum|Invoice\s*date|Date)\s*[:#-]?\s*(\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}|\d{4}-\d{2}-\d{2})/i]);
  let issueDate = rawDate;
  if (/^\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}$/.test(rawDate)) {
    const [day, month, year] = rawDate.split(/[.\-/]/);
    issueDate = `${year.length === 2 ? `20${year}` : year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  const parseAmount=value=>{const normalized=String(value||'').replace(/[^\d.,-]/g,'');const canonical=normalized.includes(',')&&normalized.lastIndexOf(',')>normalized.lastIndexOf('.')?normalized.replaceAll('.','').replace(',','.'):normalized.replaceAll(',','');const parsed=Number(canonical);return Number.isFinite(parsed)?parsed:null;};
  const totalText = find([/(?:Bruttobetrag|Bruttosumme|Gesamtbetrag|Rechnungsbetrag|Zu\s+zahlen|Total\s+due|Grand\s+total|Total)\s*[:\s]*([0-9][0-9., ]{0,18})\s*(?:EUR|€)?/i]);
  const amount = parseAmount(totalText);
  const netText=find([/(?:Nettobetrag|Nettosumme|Netto(?:betrag)?|Zwischensumme|Subtotal|Net\s+amount)\s*[:\s]*([0-9][0-9., ]{0,18})\s*(?:EUR|€)?/i]);
  const taxText=find([/(?:USt(?!\s*-?\s*Id)|MwSt|Mehrwertsteuer|VAT\s+amount|Tax\s+amount|Steuerbetrag)\s*[:\s]*([0-9][0-9., ]{0,18})\s*(?:EUR|€)?/i]);
  const sellerName=find([/(?:Lieferant|Absender|Rechnungssteller|Verkäufer|Seller|Supplier)\s*[:\s]+([^\n]{2,100})/i]);
  const buyerName=find([/(?:Rechnungsempfänger|Leistungsempfänger|Kunde|Bill\s+to|Invoice\s+to|Buyer|Customer)\s*[:\s]+([^\n]{2,100})/i]);
  const taxRateText=find([/(?:USt|MwSt|Mehrwertsteuer|VAT|Tax)(?:\s*(?:rate|Satz))?\s*[:\s]*([0-9]{1,2}(?:[.,][0-9]{1,2})?)\s*%/i]);
  const lineItems=[];
  for(const rawLine of source.split('\n').map(line=>line.trim()).filter(Boolean)){
    const match=rawLine.match(/^(.{2,100}?)\s+(\d+(?:[.,]\d+)?)\s*[x×]\s*(?:EUR\s*)?([0-9][0-9., ]{0,18})/i);
    if(match){const unitPrice=parseAmount(match[3]);if(unitPrice!==null)lineItems.push({description:match[1].trim(),quantity:Number(match[2].replace(',','.')),unitPrice,currency:'EUR',confidence:'candidate'});}
  }
  return {
    invoiceNumber: find([/(?:Rechnungsnummer|Rechnung\s*(?:Nr\.?|Nummer|#)|Invoice\s*(?:number|no\.?|#))\s*[:#-]?\s*([A-Z0-9][A-Z0-9/._-]{1,40})/i]),
    issueDate,
    totalAmount: amount,
    grossTotal:amount,
    netTotal:parseAmount(netText),
    taxTotal:parseAmount(taxText),
    taxRate:taxRateText?Number(taxRateText.replace(',','.')):null,
    sellerName,
    buyerName,
    lineItems,
    currency: /\bUSD\b|\$/.test(source) ? 'USD' : /\bGBP\b|£/.test(source) ? 'GBP' : 'EUR',
    sellerVatId: find([/(?:USt-?IdNr\.?|VAT\s*(?:ID|No\.?))\s*[:#-]?\s*([A-Z]{2}[A-Z0-9]{8,14})/i]),
  };
}
