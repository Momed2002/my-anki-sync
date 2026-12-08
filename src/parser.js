/**
 * Spaced Repetition & Image Occlusion Flashcard Parser for Obsidian Notes
 *
 * Mobile & Desktop compatible (zero Node-only dependencies).
 * Supports:
 * - Manual deck directives via YAML (`deck:`, `kategorie:`), inline (`deck: ...`, `kategorie: ...`), or tags (`#anki/Deck/Subdeck`)
 * - Single-line Basic (Question :: Answer) & Reversed (Question ::: Answer)
 * - Multi-line Basic (Question \n ? \n Answer) & Reversed (Question \n ?? \n Answer)
 * - Cloze deletions (==highlight==, {{curly}}, **bold**, custom patterns)
 * - Image Occlusion (`~~~anki-occlusion ... ~~~` blocks)
 */

const {
  checkNoteEligibility,
  resolveDeckName,
  normalizeDeckString
} = require("./deckResolver");

const ANKI_ID_COMMENT_REGEX = /<!--\s*anki:(\d+)\s*-->/i;
const ANKI_COMMENT_LINE_REGEX = /^\s*<!--\s*anki:(\d+)\s*-->\s*$/i;
const INLINE_DECK_DIRECTIVE_REGEX = /^\s*(?:@?deck|kategorie|anki-deck)\s*:(?!:)\s*(.+)$/i;
const INLINE_MATH_REGEX = /(^|[^\\$])\$([^\s$][^\n$]*?[^\s\\$]|[^\s\\$])\$(?!\d)/g;

/**
 * Pure-JS 64-bit FNV-1a / dual-32-bit hash for cross-platform (Desktop + iOS/Android Mobile) compatibility.
 * @param {string} type
 * @param {string} front
 * @param {string} back
 * @returns {string} 16-char hex hash
 */
function computeCardHash(type, front, back) {
  const input = `${type}\0${String(front || "").trim()}\0${String(back || "").trim()}`;
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;

  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }

  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  );
}

/**
 * Escape special characters for RegExp construction.
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Safely decode URI components without throwing on literal '%' characters.
 * @param {string} str
 * @returns {string}
 */
function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch (_) {
    return str;
  }
}

/**
 * Clamp a number to [0, 1] with 4 decimal places.
 * @param {number} val
 * @returns {number}
 */
function clamp01(val) {
  const num = Number(val);
  if (isNaN(num)) return 0;
  return Math.max(0, Math.min(1, Number(num.toFixed(4))));
}

/**
 * Parse the body of an `anki-occlusion` fenced code block.
 *
 * Example block content:
 *   image: ![[Pasted image 20261111235852.png]]
 *   header: Systemmodell
 *   extra: Zusatzinfo
 *   mode: hide-all
 *   rect: c1, left=0.12, top=0.25, width=0.3, height=0.15
 *
 * @param {string} rawBody
 * @param {string} [defaultMode] "hide-all" | "hide-one"
 * @returns {{
 *   imageRef: string,
 *   header: string,
 *   extra: string,
 *   mode: "hide-all" | "hide-one",
 *   rects: Array<{ clozeNum: number, left: number, top: number, width: number, height: number }>,
 *   ankiOcclusionText: string
 * } | null}
 */
function parseOcclusionBlock(rawBody, defaultMode = "hide-all") {
  const lines = String(rawBody || "").replace(/\r\n/g, "\n").split("\n");
  let imageRef = "";
  let header = "";
  let extra = "";
  let mode = defaultMode === "hide-one" ? "hide-one" : "hide-all";
  const rects = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    const imgMatch = line.match(/^(?:image|bild)\s*:\s*(.+)$/i);
    if (imgMatch) {
      let rawImg = imgMatch[1].trim();
      const wikiMatch = rawImg.match(/!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/);
      const mdMatch = rawImg.match(/!\[[^\]]*\]\(([^)]+)\)/);
      if (wikiMatch) {
        imageRef = wikiMatch[1].trim();
      } else if (mdMatch) {
        imageRef = safeDecodeURIComponent(mdMatch[1].trim().replace(/^<|>$/g, ""));
      } else {
        imageRef = rawImg.replace(/^\[\[|\]\]$/g, "").trim();
      }
      continue;
    }

    const headerMatch = line.match(/^(?:header|title|titel|kopfzeile|frage)\s*:\s*(.*)$/i);
    if (headerMatch) {
      header = headerMatch[1].trim();
      continue;
    }

    const extraMatch = line.match(/^(?:extra|back|rückseite|kommentar)\s*:\s*(.*)$/i);
    if (extraMatch) {
      extra = extraMatch[1].trim();
      continue;
    }

    const modeMatch = line.match(/^mode\s*:\s*(.+)$/i);
    if (modeMatch) {
      const mVal = modeMatch[1].trim().toLowerCase();
      mode = mVal === "hide-one" || mVal === "0" ? "hide-one" : "hide-all";
      continue;
    }

    // Parse `rect: c1, left=0.1, top=0.2, width=0.3, height=0.15` or `ellipse: c2, ...`
    const rectMatch = line.match(/^(rect|ellipse)\s*:\s*(.+)$/i);
    if (rectMatch) {
      const shapeType = rectMatch[1].toLowerCase() === "ellipse" ? "ellipse" : "rect";
      const spec = rectMatch[2];
      const cMatch = spec.match(/\bc(\d+)\b/i);
      const leftMatch = spec.match(/\b(?:left|x)\s*=\s*([0-9.]+)/i);
      const topMatch = spec.match(/\b(?:top|y)\s*=\s*([0-9.]+)/i);
      const widthMatch = spec.match(/\b(?:width|w)\s*=\s*([0-9.]+)/i);
      const heightMatch = spec.match(/\b(?:height|h)\s*=\s*([0-9.]+)/i);

      if (leftMatch && topMatch && widthMatch && heightMatch) {
        const clozeNum = cMatch ? Math.max(1, parseInt(cMatch[1], 10)) : rects.length + 1;
        rects.push({
          shape: shapeType,
          clozeNum,
          left: clamp01(leftMatch[1]),
          top: clamp01(topMatch[1]),
          width: clamp01(widthMatch[1]),
          height: clamp01(heightMatch[1])
        });
      }
      continue;
    }

    // Also support native Anki `{{c1::image-occlusion:rect:left=...:top=...:width=...:height=...:oi=1}}` lines
    const nativeRegex =
      /\{\{c(\d+)::image-occlusion:(rect|ellipse):left=([0-9.]+):top=([0-9.]+):width=([0-9.]+):height=([0-9.]+)(?::oi=([01]))?\}\}/gi;
    let nm;
    while ((nm = nativeRegex.exec(line)) !== null) {
      rects.push({
        shape: nm[2].toLowerCase() === "ellipse" ? "ellipse" : "rect",
        clozeNum: Math.max(1, parseInt(nm[1], 10)),
        left: clamp01(nm[3]),
        top: clamp01(nm[4]),
        width: clamp01(nm[5]),
        height: clamp01(nm[6])
      });
      if (nm[7] === "0") mode = "hide-one";
    }
  }

  if (!imageRef || rects.length === 0) {
    return null;
  }

  const oiFlag = mode === "hide-one" ? 0 : 1;
  const ankiOcclusionText = rects
    .map(
      (r) =>
        `{{c${r.clozeNum}::image-occlusion:${r.shape === "ellipse" ? "ellipse" : "rect"}:left=${r.left}:top=${r.top}:width=${r.width}:height=${r.height}:oi=${oiFlag}}}`
    )
    .join(" ");

  return {
    imageRef,
    header,
    extra,
    mode,
    rects,
    ankiOcclusionText
  };
}

/**
 * Serialize an Image Occlusion configuration into a clean `~~~anki-occlusion` markdown block.
 */
function serializeOcclusionBlock({ imageRef, header = "", extra = "", mode = "hide-all", rects = [] }) {
  const cleanRef = String(imageRef || "")
    .replace(/[\r\n\x00]+/g, " ")
    .trim()
    .replace(/^!?\[\[|\]\]$/g, "")
    .split("|")[0]
    .replace(/[\[\]]/g, "")
    .trim();
  const sanitizeMetaLine = (val) =>
    String(val || "")
      .replace(/[\r\n\x00]+/g, " ")
      .replace(/(?:~~~|```)/g, "")
      .trim();
  const cleanHeader = sanitizeMetaLine(header);
  const cleanExtra = sanitizeMetaLine(extra);
  const out = [
    "~~~anki-occlusion",
    `image: ![[${cleanRef}]]`
  ];
  if (cleanHeader) {
    out.push(`header: ${cleanHeader}`);
  }
  if (cleanExtra) {
    out.push(`extra: ${cleanExtra}`);
  }
  out.push(`mode: ${mode === "hide-one" ? "hide-one" : "hide-all"}`);
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const cNum = Math.max(1, Math.floor(Number(r.clozeNum) || i + 1));
    const shapeKey = r.shape === "ellipse" ? "ellipse" : "rect";
    out.push(
      `${shapeKey}: c${cNum}, left=${clamp01(r.left).toFixed(4)}, top=${clamp01(r.top).toFixed(4)}, width=${clamp01(r.width).toFixed(4)}, height=${clamp01(r.height).toFixed(4)}`
    );
  }
  out.push("~~~");
  return out.join("\n");
}

/**
 * Compute lines that belong to closed fenced code blocks (``` / ~~~) or closed $$ math blocks,
 * along with any `anki-occlusion` blocks. Unclosed blocks at EOF only mark their opening line
 * so subsequent flashcards in the note are never swallowed or accidentally deleted.
 */
function computeBlockLines(lines, startIdx = 0) {
  const lineInBlock = new Array(lines.length).fill(false);
  const occlusionBlocks = []; // { startLine, endLine, body }
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let fenceStartLine = -1;
  let inMathBlock = false;
  let mathStartLine = -1;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inMathBlock) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\n]*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const infoStr = (fenceMatch[2] || "").trim().toLowerCase();
        if (!inFence) {
          if (!(marker[0] === "`" && infoStr.includes("`"))) {
            inFence = true;
            fenceChar = marker[0];
            fenceLen = marker.length;
            fenceLang = infoStr;
            fenceStartLine = i;
            continue;
          }
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && infoStr === "") {
          for (let k = fenceStartLine; k <= i; k++) {
            lineInBlock[k] = true;
          }
          if (fenceLang === "anki-occlusion" || fenceLang === "image-occlusion") {
            occlusionBlocks.push({
              startLine: fenceStartLine,
              endLine: i,
              body: lines.slice(fenceStartLine + 1, i).join("\n")
            });
          }
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
          fenceLang = "";
          fenceStartLine = -1;
          continue;
        }
      }
    }

    if (inFence) {
      continue;
    }

    if (!inMathBlock) {
      if (trimmed.startsWith("$$") && (trimmed === "$$" || !trimmed.slice(2).includes("$$"))) {
        inMathBlock = true;
        mathStartLine = i;
        continue;
      }
    } else {
      if (/(?:^|[^\\])(?:\\\\)*\$\$/.test(trimmed)) {
        for (let k = mathStartLine; k <= i; k++) {
          lineInBlock[k] = true;
        }
        inMathBlock = false;
        mathStartLine = -1;
      }
      continue;
    }
  }

  if (inFence && fenceStartLine >= 0) {
    lineInBlock[fenceStartLine] = true;
  }
  if (inMathBlock && mathStartLine >= 0) {
    lineInBlock[mathStartLine] = true;
  }

  return { lineInBlock, occlusionBlocks };
}

/**
 * Validate that a `#tag` token is a valid Obsidian tag (cannot be purely numeric like `#1` or `#2026`).
 * @param {string} rawTag
 * @returns {boolean}
 */
function isValidObsidianTag(rawTag) {
  const s = String(rawTag || "").trim();
  if (!s.startsWith("#") || s.length <= 1) return false;
  return /[a-zA-Z_äöüÄÖÜß]/.test(s.slice(1));
}

/**
 * Decode a single YAML scalar string, handling JSON-escaped double quotes and YAML single-quote escaping.
 * @param {string} rawValue
 * @returns {string}
 */
function parseYamlScalar(rawValue) {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return "";
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch (_) {}
    return trimmed.slice(1, -1);
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Strip inline code spans, single-line math ($...$ / $$...$$), and HTML comments before tag scanning.
 * @param {string} line
 * @returns {string}
 */
function stripNonTagSpansFromLine(line) {
  return stripInlineCodeSpans(line)
    .replace(/\$\$([\s\S]+?)\$\$/g, " ")
    .replace(INLINE_MATH_REGEX, (_, prefix) => `${prefix} `)
    .replace(/<!--[\s\S]*?-->/g, " ");
}

/**
 * Parse YAML frontmatter, inline tags, and top-level deck directives from a markdown document.
 */
function parseMetadata(lines) {
  const tags = new Set();
  const frontmatterTags = new Set();
  let frontmatterDeck = null;
  let firstInlineDeck = null;
  let frontmatterEndLine = -1;

  if (lines.length > 0 && lines[0].replace(/^\uFEFF/, "").trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed === "---" || trimmed === "...") {
        frontmatterEndLine = i;
        break;
      }
    }
  }

  if (frontmatterEndLine > 0) {
    let inTagsList = false;
    for (let i = 1; i < frontmatterEndLine; i++) {
      const rawLine = lines[i];

      const deckMatch = rawLine.match(
        /^(?:deck|kategorie|category|anki-deck|ankiDeck)\s*:\s*(.+)$/i
      );
      if (deckMatch) {
        frontmatterDeck = parseYamlScalar(deckMatch[1]);
        inTagsList = false;
        continue;
      }

      const tagsMatch = rawLine.match(/^tags?\s*:\s*(.*)$/i);
      if (tagsMatch) {
        const rest = tagsMatch[1].trim();
        if (!rest) {
          inTagsList = true;
        } else if (rest.startsWith("[") && rest.endsWith("]")) {
          inTagsList = false;
          const items = rest
            .slice(1, -1)
            .split(",")
            .map((s) => parseYamlScalar(s))
            .filter(Boolean);
          for (const item of items) {
            const norm = item.startsWith("#") ? item : `#${item}`;
            tags.add(norm);
            frontmatterTags.add(norm);
          }
        } else {
          inTagsList = false;
          const items = rest
            .split(/[,\s]+/)
            .map((s) => parseYamlScalar(s))
            .filter(Boolean);
          for (const item of items) {
            const norm = item.startsWith("#") ? item : `#${item}`;
            tags.add(norm);
            frontmatterTags.add(norm);
          }
        }
        continue;
      }

      if (inTagsList) {
        const listMatch = rawLine.match(/^\s*-\s+(.+)$/);
        if (listMatch) {
          const val = parseYamlScalar(listMatch[1]);
          if (val) {
            const norm = val.startsWith("#") ? val : `#${val}`;
            tags.add(norm);
            frontmatterTags.add(norm);
          }
          continue;
        } else if (/^[^\s#][^:]*:/.test(rawLine)) {
          inTagsList = false;
        }
      }
    }
  }

  const startIdx = frontmatterEndLine >= 0 ? frontmatterEndLine + 1 : 0;
  const { lineInBlock } = computeBlockLines(lines, startIdx);

  for (let i = startIdx; i < lines.length; i++) {
    if (lineInBlock[i]) continue;
    const line = lines[i];

    const inlineDeckMatch = line.match(INLINE_DECK_DIRECTIVE_REGEX);
    if (inlineDeckMatch && !firstInlineDeck) {
      firstInlineDeck = inlineDeckMatch[1].trim();
    }

    const cleaned = stripNonTagSpansFromLine(line);

    const tagRegex = /(?:^|\s)(#[a-zA-Z0-9_\-/äöüÄÖÜß.]+)/g;
    let m;
    while ((m = tagRegex.exec(cleaned)) !== null) {
      const rawTag = m[1].replace(/\.+$/, "");
      if (isValidObsidianTag(rawTag)) {
        tags.add(rawTag);
      }
    }
  }

  return {
    frontmatterEndLine,
    tags: Array.from(tags),
    frontmatterTags: Array.from(frontmatterTags),
    frontmatterDeck,
    firstInlineDeck
  };
}

/**
 * Replace matched inline code spans in a single line with placeholders while leaving
 * unmatched backticks literal.
 */
function protectInlineCodeInLine(line, protectedSpans, tokenPrefix) {
  const ranges = findInlineCodeRanges(line);
  if (ranges.length === 0) return line;
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    out += line.slice(pos, start);
    const token = `\x00${tokenPrefix}_${protectedSpans.length}\x00`;
    protectedSpans.push(line.slice(start, end));
    out += token;
    pos = end;
  }
  out += line.slice(pos);
  return out;
}

/**
 * Protect closed fenced code blocks and matched inline code spans in text.
 */
function protectCodeInText(text, tokenPrefix) {
  const protectedSpans = [];
  const rawLines = String(text || "").split("\n");
  const outLines = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStartIdx = -1;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!inFence) {
      const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*([^\r\n]*)$/);
      if (openMatch && !(openMatch[1][0] === "`" && (openMatch[2] || "").includes("`"))) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        fenceStartIdx = i;
        continue;
      }
      outLines.push(protectInlineCodeInLine(line, protectedSpans, tokenPrefix));
    } else {
      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        const token = `\x00${tokenPrefix}_${protectedSpans.length}\x00`;
        protectedSpans.push(rawLines.slice(fenceStartIdx, i + 1).join("\n"));
        outLines.push(token);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceStartIdx = -1;
      }
    }
  }

  if (inFence && fenceStartIdx >= 0) {
    for (let k = fenceStartIdx; k < rawLines.length; k++) {
      outLines.push(protectInlineCodeInLine(rawLines[k], protectedSpans, tokenPrefix));
    }
  }

  return { working: outLines.join("\n"), protectedSpans };
}

/**
 * Strip <!--anki:12345--> comments from text while returning any found Anki ID.
 * Protects fenced code blocks and inline code spans so literal comment examples stay intact.
 */
function extractAndStripAnkiComment(text) {
  const { working: protectedText, protectedSpans } = protectCodeInText(
    text,
    "PROTECTED_COMMENT_CODE"
  );

  let working = protectedText;
  let ankiId = null;
  const match = working.match(ANKI_ID_COMMENT_REGEX);
  if (match) {
    ankiId = Number(match[1]);
  }
  working = working.replace(/<!--\s*anki:\d+\s*-->/gi, "").trimEnd();
  working = working.replace(
    /\x00PROTECTED_COMMENT_CODE_(\d+)\x00/g,
    (m, idx) => {
      const n = Number(idx);
      return n >= 0 && n < protectedSpans.length ? protectedSpans[n] : m;
    }
  );
  return { cleanText: working, ankiId };
}

/**
 * Check ONLY the first line immediately following `afterLineIdx` for an `<!--anki:ID-->` comment.
 */
function consumeTrailingCommentLines(lines, afterLineIdx, lineInBlock, consumedLines) {
  let ankiId = null;
  let idCommentLine = null;
  let lastCommentLine = afterLineIdx;

  const nextIdx = afterLineIdx + 1;
  if (nextIdx < lines.length && !lineInBlock[nextIdx]) {
    const trimmed = lines[nextIdx].trim();
    const match = trimmed.match(ANKI_COMMENT_LINE_REGEX);
    if (match) {
      ankiId = Number(match[1]);
      idCommentLine = nextIdx;
      lastCommentLine = nextIdx;
      consumedLines.add(nextIdx);
    }
  }

  return { ankiId, idCommentLine, lastCommentLine };
}

/**
 * Find the last unblocked line in [startLine, endLine] containing an `<!--anki:ID-->` comment
 * outside inline code spans.
 */
function findInlineCommentLine(lines, lineInBlock, startLine, endLine) {
  for (let k = endLine; k >= startLine; k--) {
    if (!lineInBlock[k] && ANKI_ID_COMMENT_REGEX.test(stripInlineCodeSpans(lines[k]))) {
      return k;
    }
  }
  return null;
}

/**
 * Find matched inline code span ranges [start, end) on a single line so unmatched
 * backticks do not mask subsequent card separators.
 * @param {string} line
 * @returns {Array<[number, number]>}
 */
function findInlineCodeRanges(line) {
  const runs = [];
  let idx = 0;
  while (idx < line.length) {
    if (line[idx] === "`") {
      const start = idx;
      while (idx < line.length && line[idx] === "`") {
        idx++;
      }
      runs.push({ start, end: idx, len: idx - start });
    } else {
      idx++;
    }
  }

  const ranges = [];
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      if (runs[j].len === runs[i].len && runs[j].start > runs[i].end) {
        ranges.push([runs[i].start, runs[j].end]);
        i = j;
        break;
      }
    }
  }
  return ranges;
}

/**
 * Replace matched inline code spans in a line with spaces (preserving string length/indices).
 * @param {string} line
 * @returns {string}
 */
function stripInlineCodeSpans(line) {
  const ranges = findInlineCodeRanges(line);
  if (ranges.length === 0) return line;
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    out += line.slice(pos, start) + " ".repeat(end - start);
    pos = end;
  }
  out += line.slice(pos);
  return out;
}

/**
 * Replace the first match of `regex` occurring outside inline code spans.
 */
function replaceFirstOutsideInlineCode(line, regex, replacement) {
  const ranges = findInlineCodeRanges(line);
  const singleRegex = new RegExp(regex.source, regex.flags.replace(/g/g, ""));
  if (ranges.length === 0) {
    return line.replace(singleRegex, replacement);
  }
  let out = "";
  let pos = 0;
  let replaced = false;
  for (const [start, end] of ranges) {
    const seg = line.slice(pos, start);
    if (!replaced && singleRegex.test(seg)) {
      out += seg.replace(singleRegex, replacement);
      replaced = true;
    } else {
      out += seg;
    }
    out += line.slice(start, end);
    pos = end;
  }
  const tail = line.slice(pos);
  if (!replaced && singleRegex.test(tail)) {
    out += tail.replace(singleRegex, replacement);
  } else {
    out += tail;
  }
  return out;
}

/**
 * Find matched `{{...}}` brace ranges outside inline code spans; unclosed `{{` stays unpaired.
 */
function findCurlyBraceRanges(line, codeRanges) {
  const stack = [];
  const ranges = [];
  let codeIdx = 0;

  for (let i = 0; i < line.length - 1; i++) {
    while (codeIdx < codeRanges.length && i >= codeRanges[codeIdx][1]) {
      codeIdx++;
    }
    if (
      codeIdx < codeRanges.length &&
      i >= codeRanges[codeIdx][0] &&
      i < codeRanges[codeIdx][1]
    ) {
      i = codeRanges[codeIdx][1] - 1;
      continue;
    }

    if (line[i] === "{" && line[i + 1] === "{") {
      stack.push(i);
      i++;
    } else if (line[i] === "}" && line[i + 1] === "}") {
      if (stack.length > 0) {
        const start = stack.pop();
        ranges.push([start, i + 2]);
      }
      i++;
    }
  }
  return ranges;
}

/**
 * Find matched inline `$...$` / `$$...$$` math ranges outside inline code spans.
 */
function findInlineMathRanges(line, codeRanges) {
  let clean = line;
  if (codeRanges.length > 0) {
    let out = "";
    let pos = 0;
    for (const [start, end] of codeRanges) {
      out += line.slice(pos, start) + " ".repeat(end - start);
      pos = end;
    }
    clean = out + line.slice(pos);
  }

  const ranges = [];
  const blockMathRe = /\$\$([\s\S]+?)\$\$/g;
  let bm;
  const maskedChars = clean.split("");
  while ((bm = blockMathRe.exec(clean)) !== null) {
    const start = bm.index;
    const end = bm.index + bm[0].length;
    ranges.push([start, end]);
    for (let k = start; k < end; k++) maskedChars[k] = " ";
  }

  const forInline = maskedChars.join("");
  const inlineMathRe = new RegExp(INLINE_MATH_REGEX.source, INLINE_MATH_REGEX.flags);
  let im;
  while ((im = inlineMathRe.exec(forInline)) !== null) {
    const start = im.index + im[1].length;
    const end = im.index + im[0].length;
    ranges.push([start, end]);
  }

  return ranges;
}

function mergeRanges(ranges) {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr[0] <= prev[1]) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * Split a single line by a separator (`:::` or `::`) ONLY when the separator is:
 * - NOT inside inline code (`...`)
 * - NOT inside matched Anki/curly cloze braces (`{{...}}`)
 * - NOT inside inline math (`$...$`)
 */
function splitSingleLineBySeparator(line, separator) {
  if (!separator) return null;

  const codeRanges = findInlineCodeRanges(line);
  const curlyRanges = findCurlyBraceRanges(line, codeRanges);
  const mathRanges = findInlineMathRanges(line, codeRanges);
  const protectedRanges = mergeRanges([...codeRanges, ...curlyRanges, ...mathRanges]);
  const isUniformCharSep =
    separator.length > 0 && [...separator].every((c) => c === separator[0]);

  let protIdx = 0;

  for (let i = 0; i <= line.length - separator.length; i++) {
    while (protIdx < protectedRanges.length && i >= protectedRanges[protIdx][1]) {
      protIdx++;
    }
    if (
      protIdx < protectedRanges.length &&
      i >= protectedRanges[protIdx][0] &&
      i < protectedRanges[protIdx][1]
    ) {
      i = protectedRanges[protIdx][1] - 1;
      continue;
    }

    if (line.startsWith(separator, i)) {
      if (protectedRanges.some(([s, e]) => i < e && i + separator.length > s)) {
        continue;
      }

      if (isUniformCharSep) {
        const sepChar = separator[0];
        const prevChar = i > 0 ? line[i - 1] : "";
        const nextChar =
          i + separator.length < line.length ? line[i + separator.length] : "";
        if (prevChar === sepChar || nextChar === sepChar) {
          continue;
        }
      }

      const front = line.slice(0, i).trim();
      const back = line.slice(i + separator.length).trim();

      if (front.length > 0 && back.length > 0) {
        return { front, back };
      }
    }
  }

  return null;
}

function compileCustomClozePattern(patternStr) {
  const trimmed = String(patternStr || "").trim();
  if (!trimmed) return null;

  const structMatch = trimmed.match(
    /^(.+?)\[123(\S*?)\]answer\[(\S*?)hint\](.+?)$/
  );
  if (structMatch) {
    const rawPrefix = structMatch[1];
    const idSep = escapeRegExp(structMatch[2]);
    const hintSep = escapeRegExp(structMatch[3]);
    const rawSuffix = structMatch[4];

    let prefix = escapeRegExp(rawPrefix);
    let suffix = escapeRegExp(rawSuffix);
    let bodyExpr = "[\\s\\S]+?";
    let hintExpr = "[^\\n]+?";
    let boundaryChar = "";

    if (rawPrefix === "**" && rawSuffix === "**") {
      prefix = "\\*\\*(?!\\*)";
      bodyExpr = "[^\\n*]+?";
      hintExpr = "[^\\n*]+?";
      suffix = "\\*\\*(?!\\*)";
      boundaryChar = "*";
    } else if (rawPrefix === "==" && rawSuffix === "==") {
      prefix = "==(?!=)";
      bodyExpr = "(?:(?!==)[^\\n])+?";
      hintExpr = "(?:(?!==)[^\\n])+?";
      suffix = "==(?!=)";
      boundaryChar = "=";
    } else if (rawPrefix === "{{" && rawSuffix === "}}") {
      bodyExpr = "(?:(?!\\{\\{)[^\\n])+?";
      hintExpr = "(?:(?!\\{\\{)[^\\n])+?";
      suffix = "\\}\\}(?!\\})";
    }

    const regex = new RegExp(
      `${prefix}(?:(\\d+)${idSep})?(${bodyExpr})(?:${hintSep}(${hintExpr}))?${suffix}`,
      "g"
    );
    if (boundaryChar) {
      regex._boundaryChar = boundaryChar;
    }
    return regex;
  }
  return null;
}

function processClozeText(text, settings) {
  const cleanInput = String(text || "").replace(/\x00/g, "");
  const { working: codeProtected, protectedSpans } = protectCodeInText(
    cleanInput,
    "PROTECTED_CODE"
  );
  let working = codeProtected;

  let hasCloze = false;
  let nextAutoClozeNum = 1;

  const existingAnkiClozes = [];
  const protectExistingAnkiClozes = () => {
    working = working.replace(
      /\{\{c([1-9]\d*)::((?:(?!\{\{)[\s\S])+?)\}\}(?!\})/g,
      (match, numStr) => {
        hasCloze = true;
        const num = Number(numStr);
        if (num >= nextAutoClozeNum) {
          nextAutoClozeNum = num + 1;
        }
        const token = `\x00ANKI_CLOZE_${existingAnkiClozes.length}\x00`;
        existingAnkiClozes.push(match);
        return token;
      }
    );
  };
  protectExistingAnkiClozes();

  // Protect block math and inline math so LaTeX braces like `$\frac{{a}}{{b}}$` are never turned into clozes,
  // while outer clozes like `{{$2^{10}$}}` still match cleanly.
  const protectedMath = [];
  working = working.replace(/\$\$([\s\S]+?)\$\$/g, (match) => {
    const token = `\x00PROTECTED_MATH_${protectedMath.length}\x00`;
    protectedMath.push(match);
    return token;
  });
  working = working.replace(INLINE_MATH_REGEX, (fullMatch, prefix) => {
    const token = `\x00PROTECTED_MATH_${protectedMath.length}\x00`;
    protectedMath.push(fullMatch.slice(prefix.length));
    return `${prefix}${token}`;
  });
  protectExistingAnkiClozes();

  const makeAnkiCloze = (idStr, answer, hint) => {
    const cleanAnswer = String(answer || "").trim();
    if (!cleanAnswer) return null;
    hasCloze = true;
    let cNum;
    if (idStr !== undefined && idStr !== null && idStr !== "") {
      cNum = Math.max(1, Number(idStr) || 1);
      if (cNum >= nextAutoClozeNum) {
        nextAutoClozeNum = cNum + 1;
      }
    } else {
      cNum = nextAutoClozeNum++;
    }
    const cleanHint = hint ? String(hint).trim() : "";
    const replacement = cleanHint
      ? `{{c${cNum}::${cleanAnswer}::${cleanHint}}}`
      : `{{c${cNum}::${cleanAnswer}}}`;
    const token = `\x00ANKI_CLOZE_${existingAnkiClozes.length}\x00`;
    existingAnkiClozes.push(replacement);
    return token;
  };

  // Protect runs of 3+ asterisks/equals (e.g. `***bold italic***` or `===`) so `**` / `==` clozes
  // cannot start or end inside them.
  const protectedMultiDelims = [];
  working = working.replace(/\*{3,}|={3,}/g, (match) => {
    const token = `\x00PROTECTED_DELIM_${protectedMultiDelims.length}\x00`;
    protectedMultiDelims.push(match);
    return token;
  });

  const customPatterns = Array.isArray(settings.clozePatterns)
    ? settings.clozePatterns
    : [];

  for (const patStr of customPatterns) {
    if (typeof patStr !== "string") continue;
    if (patStr.startsWith("==") && !settings.convertHighlightsToClozes) continue;
    if (patStr.startsWith("**") && !settings.convertBoldTextToClozes) continue;
    if (patStr.startsWith("{{") && !settings.convertCurlyBracketsToClozes) continue;

    const regex = compileCustomClozePattern(patStr);
    if (regex) {
      const boundaryChar = regex._boundaryChar || "";
      working = working.replace(regex, (fullMatch, idStr, answer, hint, offset, str) => {
        if (boundaryChar && offset > 0 && str[offset - 1] === boundaryChar) {
          return fullMatch;
        }
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      });
    }
  }

  if (settings.convertHighlightsToClozes) {
    working = working.replace(
      /==(?!=)(?:(\d+);;)?((?:(?!==)[^\n])+?)(?:;;((?:(?!==)[^\n])+?))?==(?!=)/g,
      (fullMatch, idStr, answer, hint, offset, str) => {
        if (offset > 0 && str[offset - 1] === "=") {
          return fullMatch;
        }
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  if (settings.convertBoldTextToClozes) {
    working = working.replace(
      /\*\*(?!\*)(?:(\d+);;)?([^\n*]+?)(?:;;([^\n*]+?))?\*\*(?!\*)/g,
      (fullMatch, idStr, answer, hint, offset, str) => {
        if (offset > 0 && str[offset - 1] === "*") {
          return fullMatch;
        }
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  if (settings.convertCurlyBracketsToClozes) {
    working = working.replace(
      /\{\{(?:(\d+);;)?((?:(?!\{\{)[^\n])+?)(?:;;((?:(?!\{\{)[^\n])+?))?\}\}(?!\})/g,
      (fullMatch, idStr, answer, hint) => {
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  const safeGet = (arr, idx) => {
    const n = Number(idx);
    return n >= 0 && n < arr.length ? arr[n] : "";
  };
  for (let pass = 0; pass < 10; pass++) {
    const prev = working;
    working = working
      .replace(/\x00ANKI_CLOZE_(\d+)\x00/g, (_, idx) => safeGet(existingAnkiClozes, idx))
      .replace(/\x00PROTECTED_DELIM_(\d+)\x00/g, (_, idx) => safeGet(protectedMultiDelims, idx))
      .replace(/\x00PROTECTED_MATH_(\d+)\x00/g, (_, idx) => safeGet(protectedMath, idx))
      .replace(/\x00PROTECTED_CODE_(\d+)\x00/g, (_, idx) => safeGet(protectedSpans, idx));
    if (working === prev) break;
  }

  return { hasCloze, convertedText: working };
}

function getExcludedTagPrefixes(settings) {
  return [
    ...(settings.flashcardTags || []),
    "#deck",
    "#kategorie"
  ]
    .map((t) =>
      String(t || "")
        .trim()
        .replace(/^#/, "")
        .replace(/\/+$/, "")
        .toLowerCase()
    )
    .filter(Boolean);
}

function isExcludedTriggerTag(rawTag, excludedPrefixes) {
  const lower = String(rawTag || "").replace(/^#/, "").toLowerCase();
  return excludedPrefixes.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`)
  );
}

/**
 * Extract valid non-trigger Obsidian `#tags` from card text (ignoring code, math, and HTML comments),
 * and strip trailing standalone card tags from the end of the text when remaining content stays non-empty.
 */
function extractInlineTagsFromText(text, settings) {
  const raw = String(text || "").replace(/\x00/g, "");
  if (!raw.includes("#")) {
    return { tags: [], cleanText: raw };
  }

  const { working: codeProtected, protectedSpans } = protectCodeInText(
    raw,
    "CARD_TAG_CODE"
  );
  const maskedExtras = [];
  let masked = codeProtected
    .replace(/\$\$([\s\S]+?)\$\$/g, (m) => {
      const tok = `\x00CARD_TAG_EXTRA_${maskedExtras.length}\x00`;
      maskedExtras.push(m);
      return tok;
    })
    .replace(INLINE_MATH_REGEX, (m, prefix) => {
      const tok = `\x00CARD_TAG_EXTRA_${maskedExtras.length}\x00`;
      maskedExtras.push(m.slice(prefix.length));
      return `${prefix}${tok}`;
    })
    .replace(/<!--[\s\S]*?-->/g, (m) => {
      const tok = `\x00CARD_TAG_EXTRA_${maskedExtras.length}\x00`;
      maskedExtras.push(m);
      return tok;
    });

  const excludedPrefixes = getExcludedTagPrefixes(settings);
  const foundTags = new Set();
  const tagRegex = /(?:^|\s)(#[a-zA-Z0-9_\-/äöüÄÖÜß.]+)/g;
  let m;
  while ((m = tagRegex.exec(masked)) !== null) {
    const rawTag = m[1].replace(/\.+$/, "");
    if (isValidObsidianTag(rawTag) && !isExcludedTriggerTag(rawTag, excludedPrefixes)) {
      foundTags.add(rawTag);
    }
  }

  if (foundTags.size > 0) {
    const singleTrailingTagRe = /(?:^|[ \t\n]+)(#[a-zA-Z0-9_\-/äöüÄÖÜß.]+)[ \t]*$/;
    while (true) {
      const tm = masked.match(singleTrailingTagRe);
      if (!tm) break;
      const rawTok = tm[1];
      const cleanTok = rawTok.replace(/\.+$/, "");
      if (
        rawTok !== cleanTok ||
        !isValidObsidianTag(cleanTok) ||
        isExcludedTriggerTag(cleanTok, excludedPrefixes)
      ) {
        break;
      }
      const candidate = masked.slice(0, tm.index).trimEnd();
      if (candidate.trim().length === 0) break;
      masked = candidate;
    }
  }

  let restored = masked
    .replace(/\x00CARD_TAG_EXTRA_(\d+)\x00/g, (_, idx) => {
      const n = Number(idx);
      return n >= 0 && n < maskedExtras.length ? maskedExtras[n] : "";
    })
    .replace(/\x00CARD_TAG_CODE_(\d+)\x00/g, (_, idx) => {
      const n = Number(idx);
      return n >= 0 && n < protectedSpans.length ? protectedSpans[n] : "";
    });

  return { tags: Array.from(foundTags), cleanText: restored };
}

function stripTriggerTagsFromCardText(text, settings) {
  const cleanInput = String(text || "").replace(/\x00/g, "");
  const triggerTags = [
    ...(settings.flashcardTags || []),
    "#deck",
    "#kategorie"
  ]
    .map((t) => String(t || "").trim())
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`));

  const { working, protectedSpans } = protectCodeInText(
    cleanInput,
    "STRIP_TRIGGER_CODE"
  );

  let result = working;
  for (const tag of triggerTags) {
    const escaped = escapeRegExp(tag);
    const regex = new RegExp(`(?:^|[ \\t]+)${escaped}(?:\\/[a-zA-Z0-9_\\-äöüÄÖÜß./]*)?(?=\\s|$)`, "gim");
    result = result.replace(regex, "");
  }
  result = result.replace(/\x00STRIP_TRIGGER_CODE_(\d+)\x00/g, (_, idx) => {
    const n = Number(idx);
    return n >= 0 && n < protectedSpans.length ? protectedSpans[n] : "";
  });
  return result.trim();
}

/**
 * Parse a markdown note into recognized flashcards (including `anki-occlusion` blocks!).
 */
function parseNote(content, notePath, settings, options = {}) {
  const normalizedContent = String(content || "").replace(/\r\n/g, "\n");
  const lines = normalizedContent.split("\n");
  const metadata = parseMetadata(lines);

  const eligibility = checkNoteEligibility(notePath, metadata.tags, settings, {
    hasExplicitDeck: Boolean(metadata.frontmatterDeck || metadata.firstInlineDeck)
  });

  const baseDeckName = resolveDeckName(notePath, settings, {
    frontmatterDeck: metadata.frontmatterDeck,
    inlineDeck: null,
    matchedFlashcardTag: eligibility.matchedTag,
    allTags: metadata.tags
  });

  if (!eligibility.eligible && !options.forceScan) {
    return {
      eligible: false,
      deckName: baseDeckName,
      noteTags: metadata.tags,
      cards: []
    };
  }

  const noteBasename = String(notePath || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/\.md$/i, "");

  // Precompute fenced code blocks, anki-occlusion blocks, and $$ math blocks
  const startLineIdx = metadata.frontmatterEndLine >= 0 ? metadata.frontmatterEndLine + 1 : 0;
  const { lineInBlock, occlusionBlocks } = computeBlockLines(lines, startLineIdx);

  const headingStack = [];
  const getHeadingContext = (excludeHeadingLine = -1) => {
    if (!settings.includeHeadingContext) return "";
    const activeTitles = headingStack
      .filter((h) => h.lineIndex !== excludeHeadingLine)
      .map((h) => h.title);
    const parts = noteBasename ? [noteBasename, ...activeTitles] : activeTitles;
    return parts.join(settings.contextSeparator || " > ");
  };

  const multilineSep = String(settings.multilineSeparator || "?").trim();
  const multilineRevSep = String(settings.multilineReversedSeparator || "??").trim();
  const endMarker = String(settings.multilineEndMarker || "").trim();

  const singleSep = String(settings.singleLineSeparator || "").trim()
    ? String(settings.singleLineSeparator)
    : "::";
  const singleRevSep = String(settings.singleLineReversedSeparator || "").trim()
    ? String(settings.singleLineReversedSeparator)
    : ":::";
  const sepCandidates = [
    { sep: singleRevSep, type: "reversed" },
    { sep: singleSep, type: "basic" }
  ].sort((a, b) => b.sep.length - a.sep.length);

  const cards = [];
  const consumedLines = new Set();

  let currentDeckName = baseDeckName;
  const lineDeckMap = new Array(lines.length).fill(baseDeckName);

  // Mark occlusion block lines and parse them
  const occlusionStartMap = new Map();
  for (const ob of occlusionBlocks) {
    occlusionStartMap.set(ob.startLine, ob);
  }

  let blockStartLine = startLineIdx;

  for (let i = startLineIdx; i < lines.length; i++) {
    lineDeckMap[i] = currentDeckName;

    if (consumedLines.has(i)) {
      blockStartLine = i + 1;
      continue;
    }

    // Check if an `anki-occlusion` fenced block starts at line `i`
    if (occlusionStartMap.has(i)) {
      const ob = occlusionStartMap.get(i);
      for (let k = ob.startLine; k <= ob.endLine; k++) {
        consumedLines.add(k);
        lineDeckMap[k] = currentDeckName;
      }

      const parsedOcclusion = parseOcclusionBlock(
        ob.body,
        settings.defaultOcclusionMode || "hide-all"
      );

      if (parsedOcclusion) {
        const trailing = consumeTrailingCommentLines(
          lines,
          ob.endLine,
          lineInBlock,
          consumedLines
        );
        const occHeaderTags = extractInlineTagsFromText(parsedOcclusion.header, settings);
        const occExtraTags = extractInlineTagsFromText(parsedOcclusion.extra, settings);
        const occTags = Array.from(new Set([...occHeaderTags.tags, ...occExtraTags.tags]));
        const occCleaned =
          occTags.length > 0
            ? {
                ...parsedOcclusion,
                header: occHeaderTags.cleanText,
                extra: occExtraTags.cleanText
              }
            : parsedOcclusion;

        cards.push({
          type: "occlusion",
          front: occCleaned.header || `Bildverdeckung (${occCleaned.imageRef})`,
          back: occCleaned.extra || `${occCleaned.rects.length} Verdeckung(en)`,
          tags: occTags,
          occlusion: occCleaned,
          context: getHeadingContext(),
          deckName: currentDeckName,
          startLine: ob.startLine,
          endLine: ob.endLine,
          idCommentLine: trailing.idCommentLine,
          ankiId: trailing.ankiId,
          hash: computeCardHash(
            "occlusion",
            `${occCleaned.imageRef}|${occCleaned.header}|${occCleaned.ankiOcclusionText}`,
            occCleaned.extra
          )
        });
        i = trailing.lastCommentLine;
      } else {
        i = ob.endLine;
      }

      blockStartLine = i + 1;
      continue;
    }

    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!lineInBlock[i]) {
      const inlineDeckMatch = rawLine.match(INLINE_DECK_DIRECTIVE_REGEX);
      if (inlineDeckMatch) {
        const normalizedPrefix = settings.deckPrefix
          ? normalizeDeckString(settings.deckPrefix)
          : "";
        const prefixParts = normalizedPrefix
          ? normalizedPrefix.split("::").filter(Boolean)
          : [];
        const newDeck = normalizeDeckString(inlineDeckMatch[1], prefixParts);
        if (newDeck) {
          currentDeckName = newDeck;
          lineDeckMap[i] = currentDeckName;
        }
        consumedLines.add(i);
        blockStartLine = i + 1;
        continue;
      }

      if (ANKI_COMMENT_LINE_REGEX.test(trimmed)) {
        consumedLines.add(i);
        blockStartLine = i + 1;
        continue;
      }

      if (trimmed === "") {
        blockStartLine = i + 1;
        continue;
      }

      const headingMatch = rawLine.match(/^\s*(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const title = headingMatch[2].trim();
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, title, lineIndex: i });
        blockStartLine = i + 1;
        continue;
      }

      const strippedTagCheck = stripTriggerTagsFromCardText(trimmed, settings);
      if (strippedTagCheck === "" && trimmed.startsWith("#")) {
        consumedLines.add(i);
        blockStartLine = i + 1;
        continue;
      }

      // 1. Check for Multi-line Separator (`??` or `?`)
      if (
        (multilineRevSep && trimmed === multilineRevSep) ||
        (multilineSep && trimmed === multilineSep)
      ) {
        const isReversed = Boolean(multilineRevSep && trimmed === multilineRevSep);

        let qStart = blockStartLine;
        let usedHeadingLine = -1;

        while (
          qStart < i &&
          !lineInBlock[qStart] &&
          (lines[qStart].trim() === "" ||
            ANKI_COMMENT_LINE_REGEX.test(lines[qStart].trim()) ||
            consumedLines.has(qStart))
        ) {
          qStart++;
        }

        let questionLines = [];
        if (qStart < i) {
          questionLines = lines.slice(qStart, i);
        } else if (
          i > startLineIdx &&
          headingStack.length > 0 &&
          headingStack[headingStack.length - 1].lineIndex === i - 1
        ) {
          usedHeadingLine = i - 1;
          qStart = i - 1;
          questionLines = [headingStack[headingStack.length - 1].title];
        }

        if (questionLines.length > 0) {
          const answerLines = [];
          let aEnd = i;

          for (let j = i + 1; j < lines.length; j++) {
            if (occlusionStartMap.has(j)) {
              break;
            }
            const jRaw = lines[j];
            const jTrim = jRaw.trim();

            if (!lineInBlock[j]) {
              if (endMarker && jTrim === endMarker) {
                aEnd = j;
                break;
              }

              if (ANKI_COMMENT_LINE_REGEX.test(jTrim)) {
                break;
              }

              if (!endMarker) {
                const nextIsMultilineSep =
                  answerLines.length > 0 &&
                  j + 1 < lines.length &&
                  !lineInBlock[j + 1] &&
                  ((multilineSep && lines[j + 1].trim() === multilineSep) ||
                    (multilineRevSep && lines[j + 1].trim() === multilineRevSep));
                if (
                  jTrim === "" ||
                  /^\s*#{1,6}\s+/.test(jRaw) ||
                  INLINE_DECK_DIRECTIVE_REGEX.test(jRaw) ||
                  (multilineSep && jTrim === multilineSep) ||
                  (multilineRevSep && jTrim === multilineRevSep) ||
                  nextIsMultilineSep ||
                  sepCandidates.some((c) => c.sep && splitSingleLineBySeparator(jRaw, c.sep))
                ) {
                  break;
                }
              }
            }

            answerLines.push(jRaw);
            aEnd = j;
          }

          if (answerLines.length > 0) {
            const rawFrontWithCheck = extractAndStripAnkiComment(questionLines.join("\n"));
            const rawFrontNoTrigger = stripTriggerTagsFromCardText(
              rawFrontWithCheck.cleanText,
              settings
            );
            const frontTagRes = extractInlineTagsFromText(rawFrontNoTrigger, settings);
            const rawFront = frontTagRes.cleanText.trim();

            const rawBackWithCheck = extractAndStripAnkiComment(answerLines.join("\n"));
            const rawBackNoTrigger = stripTriggerTagsFromCardText(
              rawBackWithCheck.cleanText,
              settings
            );
            const backTagRes = extractInlineTagsFromText(rawBackNoTrigger, settings);
            const rawBack = backTagRes.cleanText.trim();

            if (rawFront && rawBack) {
              const trailing = consumeTrailingCommentLines(
                lines,
                aEnd,
                lineInBlock,
                consumedLines
              );
              for (let k = qStart; k <= aEnd; k++) {
                consumedLines.add(k);
              }

              const inlineAnkiId =
                rawBackWithCheck.ankiId !== null
                  ? rawBackWithCheck.ankiId
                  : rawFrontWithCheck.ankiId;
              const foundAnkiId =
                trailing.ankiId !== null ? trailing.ankiId : inlineAnkiId;

              let idCommentLine = trailing.idCommentLine;
              if (idCommentLine === null && foundAnkiId !== null) {
                idCommentLine = findInlineCommentLine(lines, lineInBlock, qStart, aEnd);
              }

              const type = isReversed ? "reversed" : "basic";
              cards.push({
                type,
                front: rawFront,
                back: rawBack,
                tags: Array.from(new Set([...frontTagRes.tags, ...backTagRes.tags])),
                context: getHeadingContext(usedHeadingLine),
                deckName: currentDeckName,
                startLine: qStart,
                endLine: aEnd,
                idCommentLine,
                ankiId: foundAnkiId,
                hash: computeCardHash(type, rawFront, rawBack)
              });
              i = trailing.lastCommentLine;
              blockStartLine = i + 1;
              continue;
            }
          }
        }
        blockStartLine = i + 1;
        continue;
      }

      // 2. Check for Single-line Reversed (`:::`) or Single-line Basic (`::`)
      let matchedSingle = null;
      for (const candidate of sepCandidates) {
        if (!candidate.sep) continue;
        const splitRes = splitSingleLineBySeparator(rawLine, candidate.sep);
        if (splitRes) {
          matchedSingle = { ...splitRes, type: candidate.type };
          break;
        }
      }

      if (matchedSingle) {
        const frontExtracted = extractAndStripAnkiComment(matchedSingle.front);
        const frontNoTrigger = stripTriggerTagsFromCardText(
          frontExtracted.cleanText,
          settings
        );
        const frontTagRes = extractInlineTagsFromText(frontNoTrigger, settings);
        const frontClean = frontTagRes.cleanText.trim();

        const backExtracted = extractAndStripAnkiComment(matchedSingle.back);
        const backNoTrigger = stripTriggerTagsFromCardText(backExtracted.cleanText, settings);
        const backTagRes = extractInlineTagsFromText(backNoTrigger, settings);
        const backClean = backTagRes.cleanText.trim();

        if (frontClean && backClean) {
          const trailing = consumeTrailingCommentLines(
            lines,
            i,
            lineInBlock,
            consumedLines
          );

          const inlineAnkiId =
            backExtracted.ankiId !== null ? backExtracted.ankiId : frontExtracted.ankiId;
          const foundAnkiId =
            trailing.ankiId !== null ? trailing.ankiId : inlineAnkiId;
          const idCommentLine =
            trailing.idCommentLine !== null
              ? trailing.idCommentLine
              : inlineAnkiId !== null
              ? i
              : null;

          consumedLines.add(i);
          cards.push({
            type: matchedSingle.type,
            front: frontClean,
            back: backClean,
            tags: Array.from(new Set([...frontTagRes.tags, ...backTagRes.tags])),
            context: getHeadingContext(),
            deckName: currentDeckName,
            startLine: i,
            endLine: i,
            idCommentLine,
            ankiId: foundAnkiId,
            hash: computeCardHash(matchedSingle.type, frontClean, backClean)
          });
          i = trailing.lastCommentLine;
          blockStartLine = i + 1;
          continue;
        }
      }
    }
  }

  // 3. Second Pass: Check remaining unconsumed blocks/paragraphs for Cloze Deletions
  const clozeHeadingStack = [];
  let headingCursor = startLineIdx;

  let pStart = startLineIdx;
  while (pStart < lines.length) {
    if (consumedLines.has(pStart)) {
      pStart++;
      continue;
    }

    const lineTrim = lines[pStart].trim();
    if (
      !lineInBlock[pStart] &&
      (lineTrim === "" ||
        ANKI_COMMENT_LINE_REGEX.test(lineTrim) ||
        /^\s*#{1,6}\s+/.test(lines[pStart]) ||
        INLINE_DECK_DIRECTIVE_REGEX.test(lines[pStart]))
    ) {
      pStart++;
      continue;
    }

    let pEnd = pStart;
    while (pEnd + 1 < lines.length && !consumedLines.has(pEnd + 1)) {
      const nextRaw = lines[pEnd + 1];
      const nextTrim = nextRaw.trim();
      if (
        !lineInBlock[pEnd + 1] &&
        (nextTrim === "" ||
          ANKI_COMMENT_LINE_REGEX.test(nextTrim) ||
          /^\s*#{1,6}\s+/.test(nextRaw) ||
          INLINE_DECK_DIRECTIVE_REGEX.test(nextRaw))
      ) {
        break;
      }
      pEnd++;
    }

    while (headingCursor < pStart) {
      if (!lineInBlock[headingCursor]) {
        const hm = lines[headingCursor].match(/^\s*(#{1,6})\s+(.+)$/);
        if (hm) {
          const lvl = hm[1].length;
          const ttl = hm[2].trim();
          while (
            clozeHeadingStack.length > 0 &&
            clozeHeadingStack[clozeHeadingStack.length - 1].level >= lvl
          ) {
            clozeHeadingStack.pop();
          }
          clozeHeadingStack.push({ level: lvl, title: ttl });
        }
      }
      headingCursor++;
    }

    const rawBlock = lines.slice(pStart, pEnd + 1).join("\n");
    const strippedComment = extractAndStripAnkiComment(rawBlock);
    const noTriggerBlock = stripTriggerTagsFromCardText(strippedComment.cleanText, settings);
    const blockTagRes = extractInlineTagsFromText(noTriggerBlock, settings);
    const cleanedBlock = blockTagRes.cleanText.trim();

    if (cleanedBlock) {
      const clozeRes = processClozeText(cleanedBlock, settings);
      if (clozeRes.hasCloze) {
        const trailing = consumeTrailingCommentLines(
          lines,
          pEnd,
          lineInBlock,
          consumedLines
        );
        const foundAnkiId =
          trailing.ankiId !== null ? trailing.ankiId : strippedComment.ankiId;
        let idCommentLine = trailing.idCommentLine;
        if (idCommentLine === null && strippedComment.ankiId !== null) {
          idCommentLine = findInlineCommentLine(lines, lineInBlock, pStart, pEnd) ?? pEnd;
        }

        const contextParts = settings.includeHeadingContext
          ? [
              ...(noteBasename ? [noteBasename] : []),
              ...clozeHeadingStack.map((h) => h.title)
            ]
          : [];

        cards.push({
          type: "cloze",
          front: clozeRes.convertedText,
          back: "",
          tags: blockTagRes.tags,
          context: contextParts.join(settings.contextSeparator || " > "),
          deckName: lineDeckMap[pStart] || baseDeckName,
          startLine: pStart,
          endLine: pEnd,
          idCommentLine,
          ankiId: foundAnkiId,
          hash: computeCardHash("cloze", clozeRes.convertedText, "")
        });
      }
    }

    pStart = pEnd + 1;
  }

  cards.sort((a, b) => a.startLine - b.startLine);

  // Build note-level tags from YAML frontmatter + non-card lines so card-specific inline tags
  // stay scoped to their own card without leaking onto sibling cards.
  const cardLineSet = new Set();
  for (const c of cards) {
    for (let ln = c.startLine; ln <= c.endLine; ln++) {
      cardLineSet.add(ln);
    }
  }
  const noteLevelTagSet = new Set(metadata.frontmatterTags || []);
  for (let i = startLineIdx; i < lines.length; i++) {
    if (lineInBlock[i] || cardLineSet.has(i)) continue;
    const cleaned = stripNonTagSpansFromLine(lines[i]);
    const tagRegex = /(?:^|\s)(#[a-zA-Z0-9_\-/äöüÄÖÜß.]+)/g;
    let m;
    while ((m = tagRegex.exec(cleaned)) !== null) {
      const rawTag = m[1].replace(/\.+$/, "");
      if (isValidObsidianTag(rawTag)) {
        noteLevelTagSet.add(rawTag);
      }
    }
  }

  return {
    eligible: true,
    deckName: cards.length > 0 ? cards[0].deckName : currentDeckName,
    noteTags: Array.from(noteLevelTagSet),
    cards
  };
}

/**
 * Extract all active numeric Anki IDs from `<!--anki:ID-->` comments in a Markdown document,
 * ignoring YAML frontmatter, fenced code blocks, math blocks, and inline code spans.
 */
function extractCommentIdsFromContent(content) {
  const ids = new Set();
  const lines = String(content || "").replace(/\r\n/g, "\n").split("\n");
  const metadata = parseMetadata(lines);
  const startLineIdx = metadata.frontmatterEndLine >= 0 ? metadata.frontmatterEndLine + 1 : 0;
  const { lineInBlock } = computeBlockLines(lines, startLineIdx);
  const commentRegex = /<!--\s*anki:(\d+)\s*-->/gi;

  for (let i = startLineIdx; i < lines.length; i++) {
    if (lineInBlock[i]) continue;
    const strippedCodeLine = stripInlineCodeSpans(lines[i]);
    commentRegex.lastIndex = 0;
    let m;
    while ((m = commentRegex.exec(strippedCodeLine)) !== null) {
      ids.add(Number(m[1]));
    }
  }

  return ids;
}

function stripAnkiCommentsFromContent(content) {
  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const metadata = parseMetadata(lines);
  const startLineIdx = metadata.frontmatterEndLine >= 0 ? metadata.frontmatterEndLine + 1 : 0;
  const { lineInBlock } = computeBlockLines(lines, startLineIdx);
  const filtered = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i < startLineIdx || lineInBlock[i]) {
      filtered.push(line);
      continue;
    }
    if (/^\s*<!--\s*anki:\d+\s*-->\s*$/i.test(line)) {
      continue;
    }
    if (ANKI_ID_COMMENT_REGEX.test(stripInlineCodeSpans(line))) {
      const codeSpans = [];
      let cleanedLine = protectInlineCodeInLine(line, codeSpans, "STRIP_CODE");
      cleanedLine = cleanedLine.replace(/\s*<!--\s*anki:\d+\s*-->/gi, "");
      cleanedLine = cleanedLine.replace(
        /\x00STRIP_CODE_(\d+)\x00/g,
        (m, idx) => {
          const n = Number(idx);
          return n >= 0 && n < codeSpans.length ? codeSpans[n] : m;
        }
      );
      filtered.push(cleanedLine);
    } else {
      filtered.push(line);
    }
  }

  return filtered.join(lineEnding);
}

function applyAnkiIdsToNoteContent(content, cardIdUpdates, settings) {
  if (settings.idStorageMode === "internal") {
    return stripAnkiCommentsFromContent(content);
  }
  if (!cardIdUpdates || cardIdUpdates.length === 0) return content;

  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.replace(/\r\n/g, "\n").split("\n");

  const sorted = [...cardIdUpdates].sort((a, b) => b.card.endLine - a.card.endLine);

  for (const { card, ankiId } of sorted) {
    if (!ankiId) continue;
    const commentTag = `<!--anki:${ankiId}-->`;

    if (card.idCommentLine !== null && card.idCommentLine < lines.length) {
      const targetLine = lines[card.idCommentLine];
      if (ANKI_ID_COMMENT_REGEX.test(stripInlineCodeSpans(targetLine))) {
        lines[card.idCommentLine] = replaceFirstOutsideInlineCode(
          targetLine,
          ANKI_ID_COMMENT_REGEX,
          commentTag
        );
      } else {
        lines[card.idCommentLine] = `${targetLine.trimEnd()} ${commentTag}`;
      }
    } else if (settings.commentOnSameLine && card.startLine === card.endLine) {
      const targetLine = lines[card.endLine];
      if (ANKI_ID_COMMENT_REGEX.test(stripInlineCodeSpans(targetLine))) {
        lines[card.endLine] = replaceFirstOutsideInlineCode(
          targetLine,
          ANKI_ID_COMMENT_REGEX,
          commentTag
        );
      } else {
        lines[card.endLine] = `${targetLine.trimEnd()} ${commentTag}`;
      }
    } else {
      lines.splice(card.endLine + 1, 0, commentTag);
    }
  }

  return lines.join(lineEnding);
}

module.exports = {
  ANKI_ID_COMMENT_REGEX,
  INLINE_DECK_DIRECTIVE_REGEX,
  INLINE_MATH_REGEX,
  safeDecodeURIComponent,
  findInlineCodeRanges,
  stripInlineCodeSpans,
  computeBlockLines,
  computeCardHash,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  parseMetadata,
  splitSingleLineBySeparator,
  processClozeText,
  parseNote,
  extractAndStripAnkiComment,
  extractCommentIdsFromContent,
  stripAnkiCommentsFromContent,
  applyAnkiIdsToNoteContent
};
