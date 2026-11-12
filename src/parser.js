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
 * - Full compatibility with obsidian-spaced-repetition <!--SR:...--> comments
 */

const {
  checkNoteEligibility,
  resolveDeckName,
  normalizeDeckString
} = require("./deckResolver");

const ANKI_ID_COMMENT_REGEX = /<!--\s*anki:(\d+)\s*-->/i;
const SR_COMMENT_ONLY_REGEX = /^\s*(?:<!--\s*(?:SR:[^>]*|anki:\d+)\s*-->\s*)+$/i;
const INLINE_DECK_DIRECTIVE_REGEX = /^\s*(?:@?deck|kategorie|anki-deck)\s*:(?!:)\s*(.+)$/i;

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
        imageRef = decodeURIComponent(mdMatch[1].trim());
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
    .trim()
    .replace(/^!?\[\[|\]\]$/g, "")
    .split("|")[0]
    .trim();
  const out = [
    "~~~anki-occlusion",
    `image: ![[${cleanRef}]]`
  ];
  if (header && header.trim()) {
    out.push(`header: ${header.trim()}`);
  }
  if (extra && extra.trim()) {
    out.push(`extra: ${extra.trim()}`);
  }
  out.push(`mode: ${mode === "hide-one" ? "hide-one" : "hide-all"}`);
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    const cNum = r.clozeNum || i + 1;
    const shapeKey = r.shape === "ellipse" ? "ellipse" : "rect";
    out.push(
      `${shapeKey}: c${cNum}, left=${clamp01(r.left).toFixed(4)}, top=${clamp01(r.top).toFixed(4)}, width=${clamp01(r.width).toFixed(4)}, height=${clamp01(r.height).toFixed(4)}`
    );
  }
  out.push("~~~");
  return out.join("\n");
}

/**
 * Parse YAML frontmatter, inline tags, and top-level deck directives from a markdown document.
 */
function parseMetadata(lines) {
  const tags = new Set();
  let frontmatterDeck = null;
  let firstInlineDeck = null;
  let frontmatterEndLine = -1;

  if (lines.length > 0 && lines[0].trim() === "---") {
    let inTagsList = false;
    for (let i = 1; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (trimmed === "---" || trimmed === "...") {
        frontmatterEndLine = i;
        break;
      }

      const deckMatch = rawLine.match(
        /^(?:deck|kategorie|category|anki-deck|ankiDeck)\s*:\s*(.+)$/i
      );
      if (deckMatch) {
        frontmatterDeck = deckMatch[1].trim().replace(/^["']|["']$/g, "");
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
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          for (const item of items) {
            tags.add(item.startsWith("#") ? item : `#${item}`);
          }
        } else {
          inTagsList = false;
          const items = rest
            .split(/[,\s]+/)
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          for (const item of items) {
            tags.add(item.startsWith("#") ? item : `#${item}`);
          }
        }
        continue;
      }

      if (inTagsList) {
        const listMatch = rawLine.match(/^\s*-\s+(.+)$/);
        if (listMatch) {
          const val = listMatch[1].trim().replace(/^["']|["']$/g, "");
          if (val) {
            tags.add(val.startsWith("#") ? val : `#${val}`);
          }
          continue;
        } else if (/^\S+\s*:/.test(rawLine)) {
          inTagsList = false;
        }
      }
    }
  }

  let inFence = false;
  let fenceMarker = "";
  const startIdx = frontmatterEndLine >= 0 ? frontmatterEndLine + 1 : 0;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;

    const inlineDeckMatch = line.match(INLINE_DECK_DIRECTIVE_REGEX);
    if (inlineDeckMatch && !firstInlineDeck) {
      firstInlineDeck = inlineDeckMatch[1].trim();
    }

    const cleaned = line
      .replace(/`[^`]*`/g, " ")
      .replace(/<!--[\s\S]*?-->/g, " ");

    const tagRegex = /(?:^|\s)(#[a-zA-Z0-9_\-/äöüÄÖÜß.]+)/g;
    let m;
    while ((m = tagRegex.exec(cleaned)) !== null) {
      const rawTag = m[1].replace(/\.+$/, "");
      if (rawTag.length > 1) {
        tags.add(rawTag);
      }
    }
  }

  return {
    frontmatterEndLine,
    tags: Array.from(tags),
    frontmatterDeck,
    firstInlineDeck
  };
}

/**
 * Strip <!--anki:12345--> and <!--SR:...--> comments from text while returning any found Anki ID.
 */
function extractAndStripAnkiComment(text) {
  let ankiId = null;
  const match = text.match(ANKI_ID_COMMENT_REGEX);
  if (match) {
    ankiId = Number(match[1]);
  }
  const cleanText = text
    .replace(/<!--\s*anki:\d+\s*-->/gi, "")
    .replace(/<!--\s*SR:[^>]*-->/gi, "")
    .trimEnd();
  return { cleanText, ankiId };
}

/**
 * Scan all consecutive HTML comment lines (<!--SR:...--> and <!--anki:...-->)
 * immediately following `afterLineIdx`.
 */
function consumeTrailingCommentLines(lines, afterLineIdx, lineInBlock, consumedLines) {
  let ankiId = null;
  let idCommentLine = null;
  let lastCommentLine = afterLineIdx;

  for (let k = afterLineIdx + 1; k < lines.length; k++) {
    if (lineInBlock[k]) break;
    const trimmed = lines[k].trim();
    if (!SR_COMMENT_ONLY_REGEX.test(trimmed)) {
      break;
    }
    consumedLines.add(k);
    lastCommentLine = k;
    const extracted = extractAndStripAnkiComment(trimmed);
    if (extracted.ankiId !== null) {
      ankiId = extracted.ankiId;
      idCommentLine = k;
    }
  }

  return { ankiId, idCommentLine, lastCommentLine };
}

/**
 * Split a single line by a separator (`:::` or `::`) ONLY when the separator is:
 * - NOT inside inline code (`...`)
 * - NOT inside Anki/curly cloze braces (`{{...}}`)
 */
function splitSingleLineBySeparator(line, separator) {
  if (!separator) return null;

  let inInlineCode = false;
  let curlyDepth = 0;

  for (let i = 0; i <= line.length - separator.length; i++) {
    const ch = line[i];

    if (ch === "`") {
      inInlineCode = !inInlineCode;
      continue;
    }
    if (inInlineCode) continue;

    if (ch === "{" && line[i + 1] === "{") {
      curlyDepth++;
      i++;
      continue;
    }
    if (ch === "}" && line[i + 1] === "}") {
      if (curlyDepth > 0) curlyDepth--;
      i++;
      continue;
    }
    if (curlyDepth > 0) continue;

    if (line.startsWith(separator, i)) {
      const firstChar = separator[0];
      const lastChar = separator[separator.length - 1];
      const prevChar = i > 0 ? line[i - 1] : "";
      const nextChar =
        i + separator.length < line.length ? line[i + separator.length] : "";

      if (prevChar === firstChar || nextChar === lastChar) {
        continue;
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
    /^(.*?)\[123(\S*?)\]answer\[(\S*?)hint\](.+?)$/
  );
  if (structMatch) {
    const prefix = escapeRegExp(structMatch[1]);
    const idSep = escapeRegExp(structMatch[2]);
    const hintSep = escapeRegExp(structMatch[3]);
    const suffix = escapeRegExp(structMatch[4]);
    return new RegExp(
      `${prefix}(?:(\\d+)${idSep})?([\\s\\S]+?)(?:${hintSep}([^\\n]+?))?${suffix}`,
      "g"
    );
  }
  return null;
}

function processClozeText(text, settings) {
  const protectedSpans = [];
  const protect = (match) => {
    const token = `\x00PROTECTED_CODE_${protectedSpans.length}\x00`;
    protectedSpans.push(match);
    return token;
  };

  let working = text
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, protect)
    .replace(/`[^`\n]+`/g, protect);

  let hasCloze = false;
  let nextAutoClozeNum = 1;

  const existingAnkiClozes = [];
  working = working.replace(/\{\{c(\d+)::([\s\S]+?)\}\}/g, (match, numStr) => {
    hasCloze = true;
    const num = Number(numStr);
    if (num >= nextAutoClozeNum) {
      nextAutoClozeNum = num + 1;
    }
    const token = `\x00ANKI_CLOZE_${existingAnkiClozes.length}\x00`;
    existingAnkiClozes.push(match);
    return token;
  });

  const makeAnkiCloze = (idStr, answer, hint) => {
    const cleanAnswer = String(answer || "").trim();
    if (!cleanAnswer) return null;
    hasCloze = true;
    const cNum = idStr ? Number(idStr) : nextAutoClozeNum++;
    const cleanHint = hint ? String(hint).trim() : "";
    const replacement = cleanHint
      ? `{{c${cNum}::${cleanAnswer}::${cleanHint}}}`
      : `{{c${cNum}::${cleanAnswer}}}`;
    const token = `\x00ANKI_CLOZE_${existingAnkiClozes.length}\x00`;
    existingAnkiClozes.push(replacement);
    return token;
  };

  const customPatterns = Array.isArray(settings.clozePatterns)
    ? settings.clozePatterns
    : [];

  for (const patStr of customPatterns) {
    if (patStr.startsWith("==") && !settings.convertHighlightsToClozes) continue;
    if (patStr.startsWith("**") && !settings.convertBoldTextToClozes) continue;
    if (patStr.startsWith("{{") && !settings.convertCurlyBracketsToClozes) continue;

    const regex = compileCustomClozePattern(patStr);
    if (regex) {
      working = working.replace(regex, (fullMatch, idStr, answer, hint) => {
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      });
    }
  }

  if (settings.convertHighlightsToClozes) {
    working = working.replace(
      /==(?:(\d+);;)?([\s\S]+?)(?:;;([^\n=]+?))?==/g,
      (fullMatch, idStr, answer, hint) => {
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  if (settings.convertBoldTextToClozes) {
    working = working.replace(
      /\*\*(?:(\d+);;)?([^\n*]+?)(?:;;([^\n*]+?))?\*\*/g,
      (fullMatch, idStr, answer, hint) => {
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  if (settings.convertCurlyBracketsToClozes) {
    working = working.replace(
      /\{\{(?:(\d+);;)?([^{}\n]+?)(?:;;([^{}\n]+?))?\}\}/g,
      (fullMatch, idStr, answer, hint) => {
        const res = makeAnkiCloze(idStr, answer, hint);
        return res !== null ? res : fullMatch;
      }
    );
  }

  working = working.replace(/\x00ANKI_CLOZE_(\d+)\x00/g, (_, idx) => existingAnkiClozes[Number(idx)]);
  working = working.replace(/\x00PROTECTED_CODE_(\d+)\x00/g, (_, idx) => protectedSpans[Number(idx)]);

  return { hasCloze, convertedText: working };
}

function stripTriggerTagsFromCardText(text, settings) {
  const triggerTags = [
    ...(settings.flashcardTags || []),
    "#deck",
    "#kategorie"
  ]
    .map((t) => String(t || "").trim())
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`));

  let result = text;
  for (const tag of triggerTags) {
    const escaped = escapeRegExp(tag);
    const regex = new RegExp(`(?:^|\\s)${escaped}(?:\\/[a-zA-Z0-9_\\-äöüÄÖÜß./]*)?(?=\\s|$)`, "gi");
    result = result.replace(regex, "");
  }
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
    inlineDeck: metadata.firstInlineDeck,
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
  const lineInBlock = new Array(lines.length).fill(false);
  const occlusionBlocks = []; // { startLine, endLine, body }
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let fenceStartLine = -1;
  let inMathBlock = false;

  const startLineIdx = metadata.frontmatterEndLine >= 0 ? metadata.frontmatterEndLine + 1 : 0;

  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inMathBlock) {
      const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\n]*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const infoStr = (fenceMatch[2] || "").trim().toLowerCase();
        if (!inFence) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          fenceLang = infoStr;
          fenceStartLine = i;
          lineInBlock[i] = true;
          continue;
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && infoStr === "") {
          lineInBlock[i] = true;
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
      lineInBlock[i] = true;
      continue;
    }

    if (trimmed.startsWith("$$") && (trimmed === "$$" || !trimmed.slice(2).includes("$$"))) {
      lineInBlock[i] = true;
      inMathBlock = !inMathBlock;
      continue;
    }

    if (inMathBlock) {
      lineInBlock[i] = true;
    }
  }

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

  const singleSep = String(settings.singleLineSeparator || "::");
  const singleRevSep = String(settings.singleLineReversedSeparator || ":::");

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

      const trailing = consumeTrailingCommentLines(
        lines,
        ob.endLine,
        lineInBlock,
        consumedLines
      );

      const parsedOcclusion = parseOcclusionBlock(
        ob.body,
        settings.defaultOcclusionMode || "hide-all"
      );

      if (parsedOcclusion) {
        cards.push({
          type: "occlusion",
          front: parsedOcclusion.header || `Bildverdeckung (${parsedOcclusion.imageRef})`,
          back: parsedOcclusion.extra || `${parsedOcclusion.rects.length} Verdeckung(en)`,
          occlusion: parsedOcclusion,
          context: getHeadingContext(),
          deckName: currentDeckName,
          startLine: ob.startLine,
          endLine: ob.endLine,
          idCommentLine: trailing.idCommentLine,
          ankiId: trailing.ankiId,
          hash: computeCardHash(
            "occlusion",
            `${parsedOcclusion.imageRef}|${parsedOcclusion.header}|${parsedOcclusion.ankiOcclusionText}`,
            parsedOcclusion.extra
          )
        });
      }

      i = trailing.lastCommentLine;
      blockStartLine = i + 1;
      continue;
    }

    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!lineInBlock[i]) {
      const inlineDeckMatch = rawLine.match(INLINE_DECK_DIRECTIVE_REGEX);
      if (inlineDeckMatch) {
        const prefixParts = settings.deckPrefix
          ? String(settings.deckPrefix).trim().split(/::|\//).map((s) => s.trim()).filter(Boolean)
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

      if (SR_COMMENT_ONLY_REGEX.test(trimmed)) {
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
            SR_COMMENT_ONLY_REGEX.test(lines[qStart].trim()) ||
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
                consumedLines.add(j);
                break;
              }

              if (SR_COMMENT_ONLY_REGEX.test(jTrim)) {
                break;
              }

              if (!endMarker) {
                if (
                  jTrim === "" ||
                  /^\s*#{1,6}\s+/.test(jRaw) ||
                  INLINE_DECK_DIRECTIVE_REGEX.test(jRaw)
                ) {
                  break;
                }
              }
            }

            answerLines.push(jRaw);
            aEnd = j;
            consumedLines.add(j);
          }

          const trailing = consumeTrailingCommentLines(
            lines,
            aEnd,
            lineInBlock,
            consumedLines
          );

          if (answerLines.length > 0) {
            for (let k = qStart; k <= aEnd; k++) {
              consumedLines.add(k);
            }

            const rawFront = stripTriggerTagsFromCardText(questionLines.join("\n"), settings);
            const rawBackWithCheck = extractAndStripAnkiComment(answerLines.join("\n"));
            const foundAnkiId =
              trailing.ankiId !== null ? trailing.ankiId : rawBackWithCheck.ankiId;
            const rawBack = stripTriggerTagsFromCardText(rawBackWithCheck.cleanText, settings);

            if (rawFront && rawBack) {
              const type = isReversed ? "reversed" : "basic";
              cards.push({
                type,
                front: rawFront,
                back: rawBack,
                context: getHeadingContext(usedHeadingLine),
                deckName: currentDeckName,
                startLine: qStart,
                endLine: aEnd,
                idCommentLine: trailing.idCommentLine,
                ankiId: foundAnkiId,
                hash: computeCardHash(type, rawFront, rawBack)
              });
              i = trailing.lastCommentLine;
              blockStartLine = i + 1;
              continue;
            }
          }
        }
      }

      // 2. Check for Single-line Reversed (`:::`) or Single-line Basic (`::`)
      const sepCandidates = [
        { sep: singleRevSep, type: "reversed" },
        { sep: singleSep, type: "basic" }
      ].sort((a, b) => b.sep.length - a.sep.length);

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
        const frontClean = stripTriggerTagsFromCardText(
          extractAndStripAnkiComment(matchedSingle.front).cleanText,
          settings
        );
        const backExtracted = extractAndStripAnkiComment(matchedSingle.back);
        const backClean = stripTriggerTagsFromCardText(backExtracted.cleanText, settings);

        const trailing = consumeTrailingCommentLines(
          lines,
          i,
          lineInBlock,
          consumedLines
        );

        const foundAnkiId =
          trailing.ankiId !== null ? trailing.ankiId : backExtracted.ankiId;
        const idCommentLine =
          trailing.idCommentLine !== null
            ? trailing.idCommentLine
            : backExtracted.ankiId !== null
            ? i
            : null;

        if (frontClean && backClean) {
          consumedLines.add(i);
          cards.push({
            type: matchedSingle.type,
            front: frontClean,
            back: backClean,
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
        SR_COMMENT_ONLY_REGEX.test(lineTrim) ||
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
          SR_COMMENT_ONLY_REGEX.test(nextTrim) ||
          /^\s*#{1,6}\s+/.test(nextRaw) ||
          INLINE_DECK_DIRECTIVE_REGEX.test(nextRaw))
      ) {
        break;
      }
      pEnd++;
    }

    const currentHeadings = [];
    for (let hIdx = startLineIdx; hIdx < pStart; hIdx++) {
      if (!lineInBlock[hIdx]) {
        const hm = lines[hIdx].match(/^\s*(#{1,6})\s+(.+)$/);
        if (hm) {
          const lvl = hm[1].length;
          const ttl = hm[2].trim();
          while (
            currentHeadings.length > 0 &&
            currentHeadings[currentHeadings.length - 1].level >= lvl
          ) {
            currentHeadings.pop();
          }
          currentHeadings.push({ level: lvl, title: ttl });
        }
      }
    }

    const rawBlock = lines.slice(pStart, pEnd + 1).join("\n");
    const strippedComment = extractAndStripAnkiComment(rawBlock);
    const cleanedBlock = stripTriggerTagsFromCardText(strippedComment.cleanText, settings);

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
        const idCommentLine =
          trailing.idCommentLine !== null
            ? trailing.idCommentLine
            : strippedComment.ankiId !== null
            ? pEnd
            : null;

        const contextParts = settings.includeHeadingContext
          ? [
              ...(noteBasename ? [noteBasename] : []),
              ...currentHeadings.map((h) => h.title)
            ]
          : [];

        cards.push({
          type: "cloze",
          front: clozeRes.convertedText,
          back: "",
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

  return {
    eligible: true,
    deckName: currentDeckName,
    noteTags: metadata.tags,
    cards
  };
}

function stripAnkiCommentsFromContent(content) {
  const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const filtered = [];

  for (const line of lines) {
    if (/^\s*<!--\s*anki:\d+\s*-->\s*$/i.test(line)) {
      continue;
    }
    if (ANKI_ID_COMMENT_REGEX.test(line)) {
      filtered.push(line.replace(/\s*<!--\s*anki:\d+\s*-->/gi, ""));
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
      if (ANKI_ID_COMMENT_REGEX.test(targetLine)) {
        lines[card.idCommentLine] = targetLine.replace(ANKI_ID_COMMENT_REGEX, commentTag);
      } else {
        lines[card.idCommentLine] = `${targetLine.trimEnd()} ${commentTag}`;
      }
    } else if (settings.commentOnSameLine && card.startLine === card.endLine) {
      lines[card.endLine] = `${lines[card.endLine].trimEnd()} ${commentTag}`;
    } else {
      lines.splice(card.endLine + 1, 0, commentTag);
    }
  }

  return lines.join(lineEnding);
}

module.exports = {
  ANKI_ID_COMMENT_REGEX,
  INLINE_DECK_DIRECTIVE_REGEX,
  computeCardHash,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  parseMetadata,
  splitSingleLineBySeparator,
  processClozeText,
  parseNote,
  stripAnkiCommentsFromContent,
  applyAnkiIdsToNoteContent
};
