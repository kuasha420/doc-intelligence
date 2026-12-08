import * as path from 'path';

export interface MagicByteCheckResult {
  valid: boolean;
  detectedExt?: string;
  detectedMime?: string;
  reason?: string;
}

const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.tiff',
  '.tif',
  '.docx',
  '.xlsx',
  '.doc',
  '.xls',
  '.csv',
  '.tsv',
  '.txt',
]);

export function checkMagicBytes(
  buffer: Buffer,
  filename: string,
): MagicByteCheckResult {
  if (!buffer || buffer.length === 0) {
    return { valid: false, reason: 'Empty file buffer' };
  }

  const ext = path.extname(filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      reason: `Unsupported file extension: ${ext || '(none)'}`,
    };
  }

  // PDF: %PDF-
  if (
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return { valid: true, detectedExt: '.pdf', detectedMime: 'application/pdf' };
  }

  // PNG
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { valid: true, detectedExt: '.png', detectedMime: 'image/png' };
  }

  // JPEG
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return { valid: true, detectedExt: '.jpg', detectedMime: 'image/jpeg' };
  }

  // TIFF (II* or MM*)
  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0x49 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x2a &&
      buffer[3] === 0x00) ||
      (buffer[0] === 0x4d &&
        buffer[1] === 0x4d &&
        buffer[2] === 0x00 &&
        buffer[3] === 0x2a))
  ) {
    return { valid: true, detectedExt: '.tiff', detectedMime: 'image/tiff' };
  }

  // ZIP-based Office (DOCX, XLSX)
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  ) {
    if (ext === '.xlsx') {
      return {
        valid: true,
        detectedExt: '.xlsx',
        detectedMime:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      };
    }
    if (ext === '.docx') {
      return {
        valid: true,
        detectedExt: '.docx',
        detectedMime:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      };
    }
  }

  // Legacy OLE2 (DOC, XLS)
  if (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0 &&
    buffer[4] === 0xa1 &&
    buffer[5] === 0xb1 &&
    buffer[6] === 0x1a &&
    buffer[7] === 0xe1
  ) {
    return {
      valid: true,
      detectedExt: ext === '.xls' ? '.xls' : '.doc',
      detectedMime:
        ext === '.xls' ? 'application/vnd.ms-excel' : 'application/msword',
    };
  }

  // Text-based formats (.csv, .tsv, .txt): ensure no null bytes in sample
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    const sample = buffer.subarray(0, Math.min(buffer.length, 512));
    if (!sample.includes(0x00)) {
      const mimeMap: Record<string, string> = {
        '.csv': 'text/csv',
        '.tsv': 'text/tab-separated-values',
        '.txt': 'text/plain',
      };
      return {
        valid: true,
        detectedExt: ext,
        detectedMime: mimeMap[ext],
      };
    }
    return {
      valid: false,
      reason: `Binary null bytes detected in text file (${ext})`,
    };
  }

  return {
    valid: false,
    reason: `Magic bytes do not match declared extension ${ext}`,
  };
}
