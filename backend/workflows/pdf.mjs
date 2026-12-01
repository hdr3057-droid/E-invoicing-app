import PDFDocument from 'pdfkit';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const euro = (value, currency = 'EUR') => new Intl.NumberFormat('de-DE', { style: 'currency', currency }).format(Number(value) || 0);
const euroCents = (value, currency = 'EUR') => euro(Number(value) / 100, currency);
const date = value => value ? new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T12:00:00Z`)) : '—';
function fontFiles(){
  const regularCandidates=[process.env.LEDGERLY_PDF_FONT,'/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf','C:/Windows/Fonts/arial.ttf'].filter(Boolean);
  const boldCandidates=[process.env.LEDGERLY_PDF_FONT_BOLD,'/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf','C:/Windows/Fonts/arialbd.ttf'].filter(Boolean);
  const regular=regularCandidates.find(path=>existsSync(resolve(path))),bold=boldCandidates.find(path=>existsSync(resolve(path)));
  if(!regular||!bold)throw Object.assign(new Error('An embeddable TrueType regular and bold font are required for PDF/A generation. Install DejaVu Sans or set LEDGERLY_PDF_FONT and LEDGERLY_PDF_FONT_BOLD.'),{status:503});
  return {regular:resolve(regular),bold:resolve(bold)};
}

export function generateInvoicePdf(invoice) {
  return new Promise((resolve, reject) => {
    const fonts=fontFiles();
    const doc = new PDFDocument({ size: 'A4', pdfVersion:'1.4', subset:'PDF/A-1b', margins: { top: 48, bottom: 50, left: 48, right: 48 }, bufferPages: true, info: { Title: `Invoice ${invoice.invoiceNumber}`, Author: invoice.seller?.name || 'Ledgerly', Creator:'Ledgerly E-Invoicing' } });
    doc.registerFont('Ledgerly-Regular',fonts.regular).registerFont('Ledgerly-Bold',fonts.bold);
    doc.font('Ledgerly-Regular');
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const width = 499;
    const rule = (y, color = '#e4e9f1') => doc.moveTo(48, y).lineTo(547, y).strokeColor(color).lineWidth(0.7).stroke();
    const addressText = party => [party?.name, party?.street, `${party?.postalCode || ''} ${party?.city || ''}`.trim(), party?.country].filter(Boolean).join('\n');
    doc.fillColor('#5d53dc').font('Ledgerly-Bold').fontSize(16).text('ledgerly.', 48, 42);
    doc.fillColor('#17253c').font('Ledgerly-Bold').fontSize(26).text('RECHNUNG', 350, 43, { width: 197, align: 'right' });
    doc.fillColor('#758198').font('Ledgerly-Regular').fontSize(8).text('Strukturierte E-Rechnung · Deutschland', 300, 74, { width: 247, align: 'right' });
    rule(94, '#d8ddec');
    doc.fillColor('#7d8ba0').font('Ledgerly-Bold').fontSize(8).text('RECHNUNGSSTELLER', 48, 112);
    doc.text('RECHNUNGSEMPFÄNGER', 310, 112);
    doc.fillColor('#26354c').font('Ledgerly-Regular').fontSize(10).text(addressText(invoice.seller), 48, 130, { width: 225, lineGap: 3 });
    doc.text(addressText(invoice.buyer), 310, 130, { width: 237, lineGap: 3 });
    const detailsY = Math.max(doc.y, 202) + 24;
    rule(detailsY - 12);
    const detail = (label, value, x, w) => { doc.fillColor('#8390a3').font('Ledgerly-Bold').fontSize(7).text(label, x, detailsY, { width: w }); doc.fillColor('#26354c').font('Ledgerly-Regular').fontSize(9).text(String(value || '—'), x, detailsY + 13, { width: w }); };
    detail('RECHNUNGSNUMMER', invoice.invoiceNumber, 48, 145);
    detail('RECHNUNGSDATUM', date(invoice.issueDate), 205, 145);
    detail('LEISTUNGSDATUM', date(invoice.deliveryDate), 365, 182);
    detail('FÄLLIG AM', date(invoice.dueDate), 48, 145);
    detail('KÄUFERREFERENZ', invoice.buyerReference, 205, 342);
    const tableY = detailsY + 59;
    rule(tableY - 11, '#d8ddec');
    doc.fillColor('#8793a5').font('Ledgerly-Bold').fontSize(7).text('LEISTUNG', 48, tableY, { width: 222 });
    doc.text('MENGE', 286, tableY, { width: 48, align: 'right' });
    doc.text('EINZELPREIS', 344, tableY, { width: 76, align: 'right' });
    doc.text('NETTO', 437, tableY, { width: 110, align: 'right' });
    let y = tableY + 20;
    for (const item of invoice.lines) {
      if (y > 690) { doc.addPage(); y = 60; }
      doc.fillColor('#27374f').font('Ledgerly-Regular').fontSize(9).text(item.description, 48, y, { width: 222 });
      doc.fillColor('#536178').fontSize(8).text(`${item.quantityText} ${item.unitCode}`, 286, y, { width: 48, align: 'right' });
      doc.text(euroCents(item.unitPrice, invoice.currency), 344, y, { width: 76, align: 'right' });
      doc.fillColor('#27374f').font('Ledgerly-Bold').text(euroCents(item.net, invoice.currency), 437, y, { width: 110, align: 'right' });
      y += 23;
      if (item.discount > 0n) { doc.fillColor('#7c8798').font('Ledgerly-Regular').fontSize(7).text(`Rabatt ${item.discountRateText}%`, 48, y - 3); y += 5; }
      rule(y - 2); y += 9;
    }
    if (y > 685) { doc.addPage(); y = 60; }
    const totalX = 343, totalW = 204;
    const totalLine = (label, amount, strong = false) => { doc.fillColor(strong ? '#17253c' : '#65748a').font(strong ? 'Ledgerly-Bold' : 'Ledgerly-Regular').fontSize(strong ? 12 : 9).text(label, totalX, y, { width: 118 }); doc.text(euro(amount, invoice.currency), totalX + 118, y, { width: 86, align: 'right' }); y += strong ? 25 : 18; };
    totalLine('Nettobetrag', euroCents(invoice.net, invoice.currency));
    for (const group of invoice.taxGroups) totalLine(`Umsatzsteuer ${group.rateText}%`, euroCents(group.tax, invoice.currency));
    rule(y - 5, '#d8ddec'); y += 6; totalLine('GESAMTBETRAG', euroCents(invoice.gross, invoice.currency), true);
    if (invoice.seller?.iban) {
      y += 14;
      doc.fillColor('#26354c').font('Ledgerly-Bold').fontSize(9).text('Zahlungsinformationen', 48, y);
      doc.fillColor('#69778d').font('Ledgerly-Regular').fontSize(8).text(`Bitte zahlen Sie bis ${date(invoice.dueDate)} auf das Konto ${invoice.seller.iban}.`, 48, y + 15, { width, lineGap: 3 });
    }
    const pages = doc.bufferedPageRange();
    for (let page = pages.start; page < pages.start + pages.count; page++) {
      doc.switchToPage(page);
      const footerY = 785;
      rule(footerY - 10);
      doc.fillColor('#9aa4b3').font('Ledgerly-Regular').fontSize(7).text(`${invoice.seller?.name || 'Rechnung'}${invoice.seller?.vatId ? ` · USt-IdNr. ${invoice.seller.vatId}` : ''}`, 48, footerY, { width: 380 });
      doc.text(`Seite ${page + 1} / ${pages.count}`, 450, footerY, { width: 97, align: 'right' });
    }
    doc.end();
  });
}
