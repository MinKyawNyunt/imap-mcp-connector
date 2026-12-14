import type { ImapFlow } from 'imapflow';
import { getDocumentProxy } from 'unpdf';
import { MailError } from '../errors.js';
import { htmlToText, MAX_BODY_BYTES, truncateUtf8 } from '../format.js';
import { resolveFolder } from './folders.js';
import { downloadPart, scanStructure } from './message.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export interface AttachmentContent {
  filename: string;
  contentType: string;
  size: number;
  text: string | null;
  truncated: boolean;
  note?: string;
}

type TextKind = 'text' | 'html' | 'pdf';

function textKind(contentType: string, filename: string): TextKind | null {
  const type = contentType.toLowerCase();
  if (type === 'text/html') return 'html';
  if (type.startsWith('text/') || ['application/json', 'application/xml', 'application/csv'].includes(type)) return 'text';
  if (type === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) return 'pdf';
  return null;
}

export const MAX_PDF_PAGES = 100;
const PDF_TIME_LIMIT_MS = 10_000;

/**
 * Extracts text page by page and stops early: at MAX_PDF_PAGES, once the text passes maxBytes (the caller truncates
 * to that anyway), or after PDF_TIME_LIMIT_MS. A crafted PDF from any sender can otherwise make the shared process
 * parse every page of a huge document before a single byte of it is used.
 */
export async function pdfText(buf: Buffer, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  try {
    const deadline = Date.now() + PDF_TIME_LIMIT_MS;
    const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
    const parts: string[] = [];
    let bytes = 0;
    let read = 0;
    while (read < pages && bytes <= maxBytes && Date.now() < deadline) {
      const page = await pdf.getPage(read + 1);
      const content = await page.getTextContent();
      const text = content.items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('');
      page.cleanup();
      parts.push(text);
      bytes += Buffer.byteLength(text) + 1;
      read++;
    }
    const rest = pdf.numPages - read;
    if (rest > 0 && bytes <= maxBytes) parts.push(`[${rest} more page${rest === 1 ? '' : 's'} not extracted]`);
    return parts.join('\n');
  } finally {
    await pdf.loadingTask.destroy();
  }
}

/** Decodes bytes with the declared charset, falling back to UTF-8 for missing or unsupported labels. */
function decodeText(buf: Buffer, charset?: string): string {
  try {
    return new TextDecoder(charset || 'utf-8', { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
}

export async function getAttachment(
  client: ImapFlow,
  folderInput: string,
  uid: number,
  partId: string,
): Promise<AttachmentContent> {
  const folder = await resolveFolder(client, folderInput);
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const msg = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
    if (!msg || !msg.bodyStructure) throw new MailError('NOT_FOUND', `Message ${uid} was not found in ${folder}.`);
    const info = scanStructure(msg.bodyStructure).attachments.find((a) => a.partId === partId);
    if (!info) throw new MailError('NOT_FOUND', `Attachment part ${partId} was not found. Use get_message to list attachments.`);
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new MailError('TOO_LARGE', `Attachment is larger than the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB limit.`);
    }
    const base = { filename: info.filename, contentType: info.contentType, size: info.size };
    const kind = textKind(info.contentType, info.filename);
    if (!kind) return { ...base, text: null, truncated: false, note: 'Binary attachment; content not extracted.' };

    const { data, charset } = await downloadPart(client, uid, partId, MAX_ATTACHMENT_BYTES);
    let raw: string;
    if (kind === 'pdf') {
      try {
        raw = await pdfText(data);
      } catch {
        return { ...base, text: null, truncated: false, note: 'PDF could not be read (corrupt or password-protected).' };
      }
    } else {
      // Use the charset imapflow reports for the downloaded bytes, not the declared one: imapflow has already
      // converted inline text parts to UTF-8 (and then reports 'utf-8'); attachments keep their declared charset.
      const decoded = decodeText(data, charset);
      raw = kind === 'html' ? htmlToText(decoded) : decoded;
    }
    const { text, truncated } = truncateUtf8(raw);
    return { ...base, text, truncated };
  } finally {
    lock.release();
  }
}
