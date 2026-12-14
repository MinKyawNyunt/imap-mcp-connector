import { describe, expect, it } from 'vitest';
import { MAX_PDF_PAGES, pdfText } from '../../src/mail/ops/attachment.js';
import { pagesPdf, tinyPdf } from '../helpers/pdf.js';

describe('pdfText', () => {
  it('extracts the text of every page of a small PDF', async () => {
    expect(await pdfText(tinyPdf('Quarterly numbers'))).toContain('Quarterly numbers');
    const text = await pdfText(pagesPdf(['first page', 'second page']));
    expect(text).toContain('first page');
    expect(text).toContain('second page');
  });

  it(`stops at ${MAX_PDF_PAGES} pages and says how many were left out`, async () => {
    const texts = Array.from({ length: MAX_PDF_PAGES + 3 }, (_, i) => `page${i + 1}`);
    const text = await pdfText(pagesPdf(texts));
    expect(text).toContain(`page${MAX_PDF_PAGES}`);
    expect(text).not.toContain(`page${MAX_PDF_PAGES + 1}`);
    expect(text).toContain('[3 more pages not extracted]');
  });

  it('stops reading pages once the text passes the byte limit', async () => {
    const texts = Array.from({ length: 20 }, (_, i) => `p${i + 1}-${'x'.repeat(40)}`);
    const text = await pdfText(pagesPdf(texts), 100);
    expect(text).toContain('p1-');
    expect(text).not.toContain('p20-');
  });
});
