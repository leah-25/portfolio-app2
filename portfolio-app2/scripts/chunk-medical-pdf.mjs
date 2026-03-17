#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "fs";
import { basename, join, dirname } from "path";
import { fileURLToPath } from "url";
import https from "https";
import http from "http";

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.log(`
Usage: node chunk-medical-pdf.mjs <input.pdf | URL> [options]

Options:
  --output, -o       Output JSON path (default: output/<name>-chunks.json)
  --target-tokens    Target chunk size in estimated tokens (default: 600)
  --max-tokens       Maximum chunk size in estimated tokens (default: 1000)
  --overlap          Overlap size in estimated tokens (default: 100)
  --pretty           Pretty-print JSON output
  -h, --help         Show this help message
`);
  process.exit(0);
}

function flag(name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

const input = args[0];
const outputPath = flag("--output") || flag("-o");
const TARGET_TOKENS = parseInt(flag("--target-tokens") || "600", 10);
const MAX_TOKENS = parseInt(flag("--max-tokens") || "1000", 10);
const OVERLAP_TOKENS = parseInt(flag("--overlap") || "100", 10);
const PRETTY = args.includes("--pretty");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const __dirname = dirname(fileURLToPath(import.meta.url));

function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

/** Download a URL to a local temp file, following redirects (up to 5). */
function downloadPdf(url, dest, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error("Too many redirects"));
  const lib = url.startsWith("https") ? https : http;
  return new Promise((resolve, reject) => {
    lib.get(url, { headers: { "User-Agent": "MedicalPDFChunker/1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let loc = res.headers.location;
        if (loc.startsWith("/")) {
          const u = new URL(url);
          loc = `${u.protocol}//${u.host}${loc}`;
        }
        return resolve(downloadPdf(loc, dest, redirects + 1));
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        writeFileSync(dest, Buffer.concat(chunks));
        resolve();
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Pass 1: Page-aware text extraction (using pdfjs-dist)
// ---------------------------------------------------------------------------
async function extractText(pdfBuffer) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");

  const data = new Uint8Array(pdfBuffer);
  const doc = await getDocument({ data, useSystemFonts: true }).promise;

  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();

    // Group items by Y position to reconstruct lines, then join with newlines
    let lastY = null;
    let lines = [];
    let currentLine = "";
    for (const item of content.items) {
      const y = Math.round(item.transform[5]);
      if (item.str === "") continue; // skip empty items
      if (lastY !== null && Math.abs(y - lastY) > 3) {
        // Y position changed significantly — new line
        if (currentLine.trim()) lines.push(currentLine.trim());
        // Add extra blank line for larger gaps (paragraph breaks)
        if (lastY !== null && Math.abs(y - lastY) > 20) {
          lines.push("");
        }
        currentLine = item.str;
      } else {
        currentLine += (currentLine ? " " : "") + item.str;
      }
      lastY = y;
    }
    if (currentLine.trim()) lines.push(currentLine.trim());

    pages.push(lines.join("\n"));
  }

  // Build full text with page sentinels
  let fullText = "";
  for (let i = 0; i < pages.length; i++) {
    fullText += `<<<PAGE:${i + 1}>>>\n${pages[i]}\n`;
  }

  // Strip repeated headers/footers (lines appearing on 3+ consecutive pages)
  fullText = stripRepeatedLines(fullText, pages);

  return { fullText, totalPages: pages.length, info: doc.fingerprints };
}

function stripRepeatedLines(fullText, pages) {
  if (pages.length < 3) return fullText;

  // Find lines that appear identically on 3+ consecutive pages
  const lineCounts = new Map();
  for (const page of pages) {
    const lines = page.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.length < 5) continue; // skip very short lines
      lineCounts.set(line, (lineCounts.get(line) || 0) + 1);
    }
  }

  const repeatedLines = new Set();
  for (const [line, count] of lineCounts) {
    if (count >= Math.min(pages.length * 0.5, 3)) {
      repeatedLines.add(line);
    }
  }

  if (repeatedLines.size === 0) return fullText;

  const outputLines = fullText.split("\n").filter((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("<<<PAGE:")) return true; // keep sentinels
    return !repeatedLines.has(trimmed);
  });

  return outputLines.join("\n");
}

// ---------------------------------------------------------------------------
// Pass 2: Section-aware splitting
// ---------------------------------------------------------------------------
const SECTION_PATTERNS = [
  /^(\d+\.\d+(?:\.\d+)*)\s+([A-Z].{2,})/,             // "7.2 Pharmacological Therapy" (must start with uppercase, 3+ chars)
  /^(Section|Chapter)\s+(\d+[\w.]*)[:\s]+(.+)/i,      // "Section 7: Treatment"
  /^(Table|Figure)\s+(\d+[\w.]*)[:\s.]*(.*)/i,        // "Table 3: ..."
  /^(Appendix)\s*([A-Z\d]*)[:\s]*(.*)/i,              // "Appendix A"
  /^(References)\s*$/im,                               // "References"
  /^(Preamble)\s*$/im,                                 // "Preamble"
  /^(Top\s+\d+\s+Take-Home\s+Messages)/i,             // "Top 10 Take-Home Messages"
  // Note: "Recommendation X.Y.Z:" lines are intentionally NOT treated as section
  // headings — they stay as body text within their parent section so the full
  // recommendation block (text + class + evidence level) remains intact.
];

function detectHeading(line) {
  const trimmed = line.trim();
  for (const pattern of SECTION_PATTERNS) {
    const m = trimmed.match(pattern);
    if (m) return trimmed;
  }
  return null;
}

function splitIntoSections(fullText) {
  const lines = fullText.split("\n");
  const sections = [];
  let currentHeading = "Untitled Section";
  let currentLines = [];
  let currentPageStart = 1;
  let latestPage = 1;

  for (const line of lines) {
    // Track page numbers
    const pageMatch = line.match(/^<<<PAGE:(\d+)>>>$/);
    if (pageMatch) {
      latestPage = parseInt(pageMatch[1], 10);
      if (currentLines.length === 0) currentPageStart = latestPage;
      continue;
    }

    const heading = detectHeading(line);
    if (heading && currentLines.length > 0) {
      // Emit previous section
      sections.push({
        heading: currentHeading,
        text: currentLines.join("\n").trim(),
        pageStart: currentPageStart,
        pageEnd: latestPage,
      });
      currentHeading = heading;
      currentLines = [];
      currentPageStart = latestPage;
    } else if (heading && currentLines.length === 0) {
      currentHeading = heading;
      currentPageStart = latestPage;
    } else {
      currentLines.push(line);
    }
  }

  // Emit last section
  if (currentLines.length > 0) {
    sections.push({
      heading: currentHeading,
      text: currentLines.join("\n").trim(),
      pageStart: currentPageStart,
      pageEnd: latestPage,
    });
  }

  return sections.filter((s) => s.text.length > 0);
}

// ---------------------------------------------------------------------------
// Pass 3: Size-constrained chunking with overlap
// ---------------------------------------------------------------------------
function isRecommendationBlock(text) {
  return /Recommendation\s+\d/i.test(text) || /^Class\s+[I]+/im.test(text);
}

function splitAtParagraphs(text) {
  return text.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
}

function splitAtSentences(text) {
  return text.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 0);
}

function chunkSection(section, config) {
  const { targetTokens, maxTokens, overlapTokens } = config;
  const { heading, text, pageStart, pageEnd } = section;

  const tokens = estimateTokens(text);

  // If it fits, return as single chunk
  if (tokens <= targetTokens) {
    return [{ heading, text, pageStart, pageEnd }];
  }

  const chunks = [];
  const paragraphs = splitAtParagraphs(text);

  let currentText = "";
  let overlapText = "";

  for (let i = 0; i < paragraphs.length; i++) {
    const para = paragraphs[i];
    const paraTokens = estimateTokens(para);

    // If a single paragraph exceeds max, split at sentences
    if (paraTokens > maxTokens) {
      // Flush current
      if (currentText.trim()) {
        chunks.push({ heading, text: currentText.trim(), pageStart, pageEnd });
        overlapText = getOverlapText(currentText, overlapTokens);
        currentText = "";
      }

      const sentences = splitAtSentences(para);
      let sentChunk = overlapText;
      for (const sent of sentences) {
        if (estimateTokens(sentChunk + " " + sent) > targetTokens && sentChunk.trim()) {
          chunks.push({ heading, text: sentChunk.trim(), pageStart, pageEnd });
          overlapText = getOverlapText(sentChunk, overlapTokens);
          sentChunk = overlapText + " " + sent;
        } else {
          sentChunk += (sentChunk ? " " : "") + sent;
        }
      }
      if (sentChunk.trim()) currentText = sentChunk;
      continue;
    }

    // Check if adding this paragraph would exceed target
    const combined = currentText + (currentText ? "\n\n" : "") + para;
    if (estimateTokens(combined) > targetTokens && currentText.trim()) {
      // Check if this is a recommendation block - try to keep intact
      if (isRecommendationBlock(para) && paraTokens <= maxTokens) {
        chunks.push({ heading, text: currentText.trim(), pageStart, pageEnd });
        overlapText = getOverlapText(currentText, overlapTokens);
        currentText = overlapText + "\n\n" + para;
      } else {
        chunks.push({ heading, text: currentText.trim(), pageStart, pageEnd });
        overlapText = getOverlapText(currentText, overlapTokens);
        currentText = overlapText + "\n\n" + para;
      }
    } else {
      currentText = combined;
    }
  }

  // Flush remaining
  if (currentText.trim()) {
    chunks.push({ heading, text: currentText.trim(), pageStart, pageEnd });
  }

  return chunks;
}

function getOverlapText(text, overlapTokens) {
  const targetChars = overlapTokens * 4;
  if (text.length <= targetChars) return text;
  // Take from the end, but try to start at a sentence boundary
  const tail = text.slice(-targetChars);
  const sentStart = tail.search(/(?<=[.!?])\s+/);
  if (sentStart > 0 && sentStart < tail.length / 2) {
    return tail.slice(sentStart).trim();
  }
  return tail.trim();
}

// ---------------------------------------------------------------------------
// Metadata extraction
// ---------------------------------------------------------------------------
function extractMetadata(text) {
  const meta = {
    has_table: false,
    has_recommendation: false,
    recommendation_class: null,
    evidence_level: null,
  };

  // Table detection: tab-separated or pipe-delimited
  if (/\t.*\t/m.test(text) || /\|.*\|.*\|/m.test(text)) {
    meta.has_table = true;
  }

  // Recommendation detection
  if (/Recommendation\s+\d/i.test(text) || /\bCOR\b/i.test(text)) {
    meta.has_recommendation = true;
  }

  // Class extraction (Class I, IIa, IIb, III)
  const classMatch = text.match(/Class\s+(III|IIb|IIa|II|I)\b/i);
  if (classMatch) {
    meta.has_recommendation = true;
    meta.recommendation_class = classMatch[1].toUpperCase();
  }

  // Evidence level
  const loeMatch =
    text.match(/Level\s+of\s+Evidence[:\s]+([A-C](?:-[A-Z]{1,2})?)/i) ||
    text.match(/\(LOE[:\s]+([A-C](?:-[A-Z]{1,2})?)\)/i) ||
    text.match(/\bLOE\s+([A-C](?:-[A-Z]{1,2})?)\b/i);
  if (loeMatch) {
    meta.evidence_level = loeMatch[1].toUpperCase();
  }

  return meta;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log("Medical PDF Guideline Chunker");
  console.log("=============================\n");

  // Resolve input (URL or file)
  let pdfBuffer;
  let sourceName;

  if (input.startsWith("http://") || input.startsWith("https://")) {
    console.log(`Downloading PDF from: ${input}`);
    const tmpPath = join(__dirname, ".tmp-download.pdf");
    try {
      await downloadPdf(input, tmpPath);
      pdfBuffer = readFileSync(tmpPath);
      sourceName = basename(new URL(input).pathname) || "downloaded.pdf";
      if (!sourceName.endsWith(".pdf")) sourceName += ".pdf";
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }
    console.log(`Downloaded: ${(pdfBuffer.length / 1024 / 1024).toFixed(1)} MB\n`);
  } else {
    console.log(`Reading PDF from: ${input}`);
    pdfBuffer = readFileSync(input);
    sourceName = basename(input);
  }

  // Pass 1: Extract text
  console.log("Pass 1: Extracting text with page tracking...");
  const { fullText, totalPages, info } = await extractText(pdfBuffer);
  console.log(`  Pages: ${totalPages}`);
  console.log(`  Characters: ${fullText.length.toLocaleString()}\n`);

  // Pass 2: Split into sections
  console.log("Pass 2: Splitting into sections...");
  const sections = splitIntoSections(fullText);
  console.log(`  Sections found: ${sections.length}\n`);

  // Pass 3: Chunk sections
  console.log("Pass 3: Chunking sections with overlap...");
  const config = {
    targetTokens: TARGET_TOKENS,
    maxTokens: MAX_TOKENS,
    overlapTokens: OVERLAP_TOKENS,
  };

  const allChunks = [];
  for (const section of sections) {
    const sectionChunks = chunkSection(section, config);
    allChunks.push(...sectionChunks);
  }

  // Build output
  const chunks = allChunks.map((chunk, i) => ({
    id: `chunk-${String(i).padStart(4, "0")}`,
    document: sourceName,
    section: chunk.heading,
    page_start: chunk.pageStart,
    page_end: chunk.pageEnd,
    chunk_index: i,
    total_chunks: allChunks.length,
    token_estimate: estimateTokens(chunk.text),
    text: chunk.text,
    metadata: extractMetadata(chunk.text),
  }));

  const output = {
    source_file: sourceName,
    created_at: new Date().toISOString(),
    total_pages: totalPages,
    total_chunks: chunks.length,
    chunk_config: {
      target_tokens: TARGET_TOKENS,
      max_tokens: MAX_TOKENS,
      overlap_tokens: OVERLAP_TOKENS,
    },
    chunks,
  };

  // Write output
  const outDir = join(__dirname, "output");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const outFile =
    outputPath || join(outDir, `${sourceName.replace(/\.pdf$/i, "")}-chunks.json`);

  writeFileSync(outFile, JSON.stringify(output, null, PRETTY ? 2 : undefined));

  console.log(`  Total chunks: ${chunks.length}`);
  console.log(`  Avg tokens/chunk: ${Math.round(chunks.reduce((s, c) => s + c.token_estimate, 0) / chunks.length)}`);
  console.log(`\nOutput written to: ${outFile}`);

  // Summary stats
  const withRec = chunks.filter((c) => c.metadata.has_recommendation).length;
  const withTable = chunks.filter((c) => c.metadata.has_table).length;
  console.log(`\nMetadata summary:`);
  console.log(`  Chunks with recommendations: ${withRec}`);
  console.log(`  Chunks with tables: ${withTable}`);
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
