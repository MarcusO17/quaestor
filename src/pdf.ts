import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";

export function isPdfFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === ".pdf";
}

export function getPdfPageCount(pdfPath: string): number {
  const fileData = fs.readFileSync(pdfPath);
  const doc = mupdf.Document.openDocument(fileData, "application/pdf");
  try {
    return doc.countPages();
  } finally {
    doc.destroy();
  }
}

/**
 * Parses a 1-based page spec like "1,3-5" into a sorted, deduplicated list of
 * valid page numbers within `1..totalPages`.
 */
export function parsePageSpec(spec: string, totalPages: number): number[] {
  const pages = new Set<number>();
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const start = Math.max(1, Number(range[1]));
      const end = Math.min(totalPages, Number(range[2]));
      for (let p = start; p <= end; p++) {
        pages.add(p);
      }
    } else if (/^\d+$/.test(trimmed)) {
      const p = Number(trimmed);
      if (p >= 1 && p <= totalPages) {
        pages.add(p);
      }
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function renderPage(
  doc: mupdf.Document,
  pageIndex: number,
  dpi: number,
): Buffer {
  const page = doc.loadPage(pageIndex);
  try {
    const scale = dpi / 72;
    const matrix = mupdf.Matrix.scale(scale, scale);
    const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false);
    try {
      return Buffer.from(pixmap.asPNG());
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

/**
 * Extracts selectable text from specific 1-based pages (or all pages if omitted)
 * using MuPDF. Digital bank-statement PDFs return clean text in ~5ms with 0 VRAM.
 */
export function extractPdfPagesText(
  pdfPath: string,
  selectedPages?: number[],
): Array<{ pageNumber: number; text: string }> {
  const fileData = fs.readFileSync(pdfPath);
  const doc = mupdf.Document.openDocument(fileData, "application/pdf");
  try {
    const total = doc.countPages();
    const targetPages =
      selectedPages && selectedPages.length > 0
        ? selectedPages.filter((p) => p >= 1 && p <= total)
        : Array.from({ length: total }, (_, i) => i + 1);

    return targetPages.map((pageNumber) => {
      const page = doc.loadPage(pageNumber - 1);
      try {
        const st = page.toStructuredText("preserve-whitespace");
        try {
          return { pageNumber, text: st.asText().trim() };
        } finally {
          st.destroy();
        }
      } finally {
        page.destroy();
      }
    });
  } finally {
    doc.destroy();
  }
}

/**
 * Renders selected 1-based pages (or all pages if omitted) of a PDF file into PNG buffers.
 */
export function renderPdfPagesToPng(
  pdfPath: string,
  dpi = 150,
  selectedPages?: number[],
): Array<{ pageNumber: number; buffer: Buffer }> {
  const fileData = fs.readFileSync(pdfPath);
  const doc = mupdf.Document.openDocument(fileData, "application/pdf");
  try {
    const total = doc.countPages();
    const targetPages =
      selectedPages && selectedPages.length > 0
        ? selectedPages.filter((p) => p >= 1 && p <= total)
        : Array.from({ length: total }, (_, i) => i + 1);

    return targetPages.map((pageNumber) => ({
      pageNumber,
      buffer: renderPage(doc, pageNumber - 1, dpi),
    }));
  } finally {
    doc.destroy();
  }
}

/**
 * Renders a specific 1-based page of a PDF to a PNG buffer for fast inline previews.
 */
export function renderPdfPageToPng(
  pdfPath: string,
  pageNumber = 1,
  dpi = 120,
): Buffer {
  const fileData = fs.readFileSync(pdfPath);
  const doc = mupdf.Document.openDocument(fileData, "application/pdf");
  try {
    const total = doc.countPages();
    if (total === 0) {
      throw new Error("PDF has no pages");
    }
    const clamped = Math.min(Math.max(1, pageNumber), total);
    return renderPage(doc, clamped - 1, dpi);
  } finally {
    doc.destroy();
  }
}
