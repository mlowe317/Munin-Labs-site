// Detects a file's real type from its first bytes, so a renamed file or a wrong
// Content-Type cannot reach Document AI or Claude as something it is not.

export function sniffMimeType(buf) {
  const b = Buffer.from(buf.subarray ? buf.subarray(0, 16) : buf.slice(0, 16));
  const ascii = b.toString('latin1');
  if (ascii.startsWith('%PDF-')) return 'application/pdf';
  if (b[0] === 0x89 && ascii.slice(1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'image/gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'image/webp';
  if (ascii.startsWith('II*\0') || ascii.startsWith('MM\0*')) return 'image/tiff';
  if (ascii.startsWith('BM')) return 'image/bmp';
  return null;
}
