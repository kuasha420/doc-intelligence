import { checkMagicBytes } from './magic-bytes';

describe('checkMagicBytes', () => {
  it('accepts valid PDF magic bytes', () => {
    const buf = Buffer.from('%PDF-1.7\n1 0 obj', 'utf8');
    const res = checkMagicBytes(buf, 'invoice.pdf');
    expect(res.valid).toBe(true);
    expect(res.detectedExt).toBe('.pdf');
    expect(res.detectedMime).toBe('application/pdf');
  });

  it('rejects spoofed PDF with text content', () => {
    const buf = Buffer.from('not really a pdf file', 'utf8');
    const res = checkMagicBytes(buf, 'fake.pdf');
    expect(res.valid).toBe(false);
  });

  it('accepts valid PNG magic bytes', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const res = checkMagicBytes(buf, 'scan.png');
    expect(res.valid).toBe(true);
    expect(res.detectedMime).toBe('image/png');
  });

  it('accepts valid XLSX (PKZIP) magic bytes', () => {
    const buf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const res = checkMagicBytes(buf, 'ledger.xlsx');
    expect(res.valid).toBe(true);
    expect(res.detectedExt).toBe('.xlsx');
  });

  it('accepts valid CSV text without null bytes', () => {
    const buf = Buffer.from('invoice_number,total\nINV-1001,1100.00\n', 'utf8');
    const res = checkMagicBytes(buf, 'invoices.csv');
    expect(res.valid).toBe(true);
    expect(res.detectedMime).toBe('text/csv');
  });

  it('rejects CSV containing null bytes', () => {
    const buf = Buffer.from([0x41, 0x00, 0x42]);
    const res = checkMagicBytes(buf, 'corrupt.csv');
    expect(res.valid).toBe(false);
  });

  it('rejects unsupported extensions', () => {
    const buf = Buffer.from('MZ\x90\x00', 'binary');
    const res = checkMagicBytes(buf, 'malware.exe');
    expect(res.valid).toBe(false);
  });

  it('rejects .bmp and .webp extensions for format parity', () => {
    const bmpBuf = Buffer.from([0x42, 0x4d, 0x00, 0x00]);
    expect(checkMagicBytes(bmpBuf, 'scan.bmp').valid).toBe(false);

    const webpBuf = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary');
    expect(checkMagicBytes(webpBuf, 'scan.webp').valid).toBe(false);
  });
});
