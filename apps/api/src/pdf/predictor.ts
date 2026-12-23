// PNG predictors of a Flate stream (PDF 32000-1, 7.4.4.4), undone: pdf-lib leaves them in what it decodes.
import { type PDFDict, PDFName, PDFNumber } from '@cantoo/pdf-lib';

/** PNG predictor rows undone (a filter byte, then the row). Throws on a row filter it does not know. */
export function unpredict(bytes: Uint8Array, parms: PDFDict): Uint8Array {
  const num = (key: string, fallback: number): number => {
    const value = parms.lookup(PDFName.of(key));
    return value instanceof PDFNumber ? value.asNumber() : fallback;
  };
  const bits = num('Colors', 1) * num('BitsPerComponent', 8);
  const bpp = Math.max(1, Math.ceil(bits / 8));
  const width = Math.ceil((bits * num('Columns', 1)) / 8);
  const out = new Uint8Array(Math.floor(bytes.length / (width + 1)) * width);
  for (let row = 0; (row + 1) * (width + 1) <= bytes.length; row++) {
    const filter = bytes[row * (width + 1)] as number;
    for (let k = 0; k < width; k++) {
      const raw = bytes[row * (width + 1) + 1 + k] as number;
      const at = row * width + k;
      const left = k >= bpp ? (out[at - bpp] as number) : 0;
      const up = row > 0 ? (out[at - width] as number) : 0;
      const upLeft = row > 0 && k >= bpp ? (out[at - width - bpp] as number) : 0;
      const p = left + up - upLeft;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left : Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      if (predicted === undefined) throw new Error('unknown PNG row filter');
      out[at] = (raw + predicted) & 0xff;
    }
  }
  return out;
}
