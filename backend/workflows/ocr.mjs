import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractOcrCandidates } from './quality.mjs';

const execFile = promisify(execFileCallback);

export async function extractOrdinaryPdfCandidates(pdf) {
  const directory = await mkdtemp(join(tmpdir(), 'ledgerly-ocr-'));
  const input = join(directory, 'invoice.pdf');
  try {
    await writeFile(input, pdf, { flag: 'wx', mode: 0o600 });
    let text = '';
    try {
      const result = await execFile('pdftotext', ['-f', '1', '-l', '10', '-layout', input, '-'], { timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true });
      text = result.stdout || '';
    } catch (error) {
      if (error.code !== 'ENOENT' && !error.killed) throw Object.assign(new Error('The PDF text reader could not process this file.'), { status: 422 });
    }
    if (text.replace(/\s/g, '').length < 30) {
      try {
        const info = await execFile('pdfinfo', [input], { timeout: 15_000, maxBuffer: 100_000, windowsHide: true });
        const pages = Number(info.stdout.match(/^Pages:\s+(\d+)/m)?.[1] || 0);
        if (pages > 10) throw Object.assign(new Error('OCR review is limited to the first ten pages. Split this document into smaller files.'), { status: 413 });
        const prefix = join(directory, 'page');
        await execFile('pdftoppm', ['-f', '1', '-l', String(Math.max(1, pages)), '-r', '150', '-png', input, prefix], { timeout: 45_000, maxBuffer: 200_000, windowsHide: true });
        const pagesRendered = (await readdir(directory)).filter(name => /^page-\d+\.png$/.test(name)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
        for (const page of pagesRendered) {
          const result = await execFile(process.env.TESSERACT_BIN || 'tesseract', [join(directory, page), 'stdout', '-l', process.env.TESSERACT_LANG || 'deu+eng', '--psm', '6'], { timeout: 45_000, maxBuffer: 1_000_000, windowsHide: true });
          text += `\n${result.stdout || ''}`;
        }
      } catch (error) {
        if (error.status) throw error;
        if (error.code === 'ENOENT') throw Object.assign(new Error('This PDF has no readable embedded text and the OCR tools are not installed. Deploy pdftoppm and Tesseract with German and English language data to process scanned PDFs.'), { status: 503 });
        if (error.killed) throw Object.assign(new Error('PDF OCR timed out. Try a smaller or clearer scan.'), { status: 422 });
        throw Object.assign(new Error('The scanned PDF could not be rendered for OCR review.'), { status: 422 });
      }
    }
    if (text.replace(/\s/g, '').length < 20) throw Object.assign(new Error('No readable invoice text was found. Enter the invoice data manually after reviewing the original.'), { status: 422 });
    return { candidates: extractOcrCandidates(text), text: text.slice(0, 100_000), engine: 'pdftotext/Tesseract (best effort)' };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
