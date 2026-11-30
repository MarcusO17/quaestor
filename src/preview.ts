import fs from "node:fs";
import sharp from "sharp";
import { isPdfFile, renderPdfPageToPng } from "./pdf.js";

const previewCache = new Map<string, string[]>();

/**
 * Renders an image (or specific 1-based PDF page) into 24-bit TrueColor Unicode
 * half-block (`▀`) ANSI lines suitable for inline display inside an Ink `<Text>` panel.
 */
export async function renderTerminalPreview(
  filePath: string,
  maxCols = 38,
  maxRows = 16,
  pdfPage = 1,
): Promise<string[]> {
  const cacheKey = `${filePath}|p${pdfPage}|${maxCols}x${maxRows}`;
  const cached = previewCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const maxPixelHeight = maxRows * 2;
  const input: string | Buffer = isPdfFile(filePath)
    ? renderPdfPageToPng(filePath, pdfPage, 120)
    : filePath;

  const { data, info } = await sharp(input)
    .rotate()
    .resize({
      width: maxCols,
      height: maxPixelHeight,
      fit: "inside",
      withoutEnlargement: false,
    })
    .flatten({ background: { r: 18, g: 20, b: 24 } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const channels = info.channels;
  const lines: string[] = [];

  for (let y = 0; y < height; y += 2) {
    let line = "";
    for (let x = 0; x < width; x++) {
      const topIdx = (y * width + x) * channels;
      const r1 = data[topIdx];
      const g1 = data[topIdx + 1];
      const b1 = data[topIdx + 2];

      if (y + 1 < height) {
        const botIdx = ((y + 1) * width + x) * channels;
        const r2 = data[botIdx];
        const g2 = data[botIdx + 1];
        const b2 = data[botIdx + 2];
        line += `\x1b[38;2;${r1};${g1};${b1}m\x1b[48;2;${r2};${g2};${b2}m▀`;
      } else {
        line += `\x1b[38;2;${r1};${g1};${b1}m\x1b[49m▀`;
      }
    }
    line += "\x1b[0m";
    lines.push(line);
  }

  previewCache.set(cacheKey, lines);
  return lines;
}
