/**
 * Markdown -> Anki HTML Formatter & Media Link Extractor
 *
 * Converts Obsidian Markdown (including code blocks, LaTeX math, Cloze syntax,
 * wikilinks, images/audio, lists, and formatting) into clean HTML for Anki.
 */

const { findInlineCodeRanges, INLINE_MATH_REGEX, safeDecodeURIComponent } = require("./parser");

const MEDIA_IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?)$/i;
const MEDIA_AUDIO_EXT_REGEX = /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i;
const SAFE_DATA_IMAGE_URI_REGEX = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_LINK_PROTOCOL_REGEX = /^(?:https?:\/\/|mailto:|obsidian:\/\/)/i;

/**
 * Escape HTML special characters.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Convert a Markdown string into Anki-compatible HTML while extracting media references.
 *
 * @param {string} markdown
 * @returns {{ html: string, mediaRefs: string[] }}
 */
function formatMarkdownForAnki(markdown) {
  if (!markdown || !String(markdown).trim()) {
    return { html: "", mediaRefs: [] };
  }

  const mediaRefs = [];
  const placeholders = [];
  const putPlaceholder = (htmlSnippet) => {
    const token = `\x00HTML_PLACEHOLDER_${placeholders.length}\x00`;
    placeholders.push(htmlSnippet);
    return token;
  };

  let text = String(markdown).replace(/\r\n/g, "\n").replace(/\x00/g, "").trim();

  // 1. Protect Fenced Code Blocks (```lang ... ``` or ~~~lang ... ~~~) line-by-line
  const rawLines = text.split("\n");
  const nonFencedLines = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let fenceStartIdx = -1;
  let fenceBodyLines = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!inFence) {
      const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*([^\n]*)$/);
      if (openMatch && !(openMatch[1][0] === "`" && (openMatch[2] || "").includes("`"))) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        fenceLang = (openMatch[2] || "").trim().toLowerCase();
        fenceStartIdx = i;
        fenceBodyLines = [];
        continue;
      }
      nonFencedLines.push(line);
    } else {
      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        const safeLangClass = fenceLang.split(/\s+/)[0].replace(/[^a-z0-9_+-]/gi, "");
        const langClass = safeLangClass ? ` class="language-${safeLangClass}"` : "";
        const langBadge = fenceLang
          ? `<div class="my-anki-code-lang">${escapeHtml(fenceLang)}</div>`
          : "";
        nonFencedLines.push(
          putPlaceholder(
            `<div class="my-anki-code-block">${langBadge}<pre><code${langClass}>${escapeHtml(
              fenceBodyLines.join("\n")
            )}</code></pre></div>`
          )
        );
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceLang = "";
        fenceStartIdx = -1;
        fenceBodyLines = [];
      } else {
        fenceBodyLines.push(line);
      }
    }
  }
  if (inFence && fenceStartIdx >= 0) {
    nonFencedLines.push(...rawLines.slice(fenceStartIdx));
  }

  // 2. Protect Inline Code (`...` and ``...``) via balanced span detection
  text = nonFencedLines
    .map((line) => {
      const ranges = findInlineCodeRanges(line);
      if (ranges.length === 0) return line;
      let out = "";
      let pos = 0;
      for (const [start, end] of ranges) {
        out += line.slice(pos, start);
        const rawSpan = line.slice(start, end);
        const m = rawSpan.match(/^(`+)([\s\S]*?)\1$/);
        const codeBody = m ? m[2] : rawSpan;
        out += putPlaceholder(`<code class="my-anki-inline-code">${escapeHtml(codeBody)}</code>`);
        pos = end;
      }
      out += line.slice(pos);
      return out;
    })
    .join("\n");

  // 3. Protect Block Math ($$ ... $$) -> Anki MathJax \[ ... \]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => {
    return putPlaceholder(`\\[${escapeHtml(math.trim())}\\]`);
  });

  // 4. Protect Inline Math ($ ... $) -> Anki MathJax \( ... \) (skipping currency like $5 / $10)
  text = text.replace(INLINE_MATH_REGEX, (_, prefix, math) => {
    return `${prefix}${putPlaceholder(`\\(${escapeHtml(math.trim())}\\)`)}`;
  });

  // 5. Extract Obsidian Wiki Media Embeds: ![[image.png]] or ![[folder/image.png|300]]
  text = text.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, rawTarget, sizeSpec) => {
    const cleanTarget = rawTarget.trim().replace(/\\/g, "/").split("#")[0].split("?")[0].trim();
    // AnkiConnect normalizes stored media filenames to lowercase on Linux
    const fileName = cleanTarget.split("/").pop().toLowerCase();

    if (
      !cleanTarget ||
      (!MEDIA_IMAGE_EXT_REGEX.test(fileName) && !MEDIA_AUDIO_EXT_REGEX.test(fileName))
    ) {
      return sizeSpec ? sizeSpec.trim() : rawTarget.trim().replace(/^#/, "");
    }

    mediaRefs.push(cleanTarget);

    if (MEDIA_AUDIO_EXT_REGEX.test(fileName)) {
      return putPlaceholder(`[sound:${escapeHtml(fileName)}]`);
    }

    let widthAttr = "";
    if (sizeSpec) {
      const widthMatch = sizeSpec.trim().match(/^(\d+)(?:x(\d+))?$/);
      if (widthMatch) {
        widthAttr = ` width="${widthMatch[1]}"${
          widthMatch[2] ? ` height="${widthMatch[2]}"` : ""
        }`;
      }
    }
    return putPlaceholder(`<img src="${escapeHtml(fileName)}"${widthAttr}>`);
  });

  // 6. Extract Standard Markdown Images & Audio: ![alt](path/to/image.png)
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, rawUrl) => {
    const cleanUrl = rawUrl.trim().replace(/^<|>$/g, "");
    if (
      (/^https?:\/\//i.test(cleanUrl) || SAFE_DATA_IMAGE_URI_REGEX.test(cleanUrl)) &&
      !/[\x00-\x1f\x7f]/.test(cleanUrl)
    ) {
      return putPlaceholder(
        `<img src="${escapeHtml(cleanUrl)}" alt="${escapeHtml(alt)}">`
      );
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(cleanUrl) && !/^[a-zA-Z]:[\\/]/.test(cleanUrl)) {
      return putPlaceholder(escapeHtml(alt || ""));
    }
    const decoded = safeDecodeURIComponent(cleanUrl).replace(/\\/g, "/");
    const cleanPath = decoded.split("#")[0].split("?")[0].trim();
    const fileName = cleanPath.split("/").pop().toLowerCase();

    if (MEDIA_AUDIO_EXT_REGEX.test(fileName)) {
      mediaRefs.push(cleanPath);
      return putPlaceholder(`[sound:${escapeHtml(fileName)}]`);
    }

    if (cleanPath && MEDIA_IMAGE_EXT_REGEX.test(fileName)) {
      mediaRefs.push(cleanPath);
      return putPlaceholder(
        `<img src="${escapeHtml(fileName)}" alt="${escapeHtml(alt)}">`
      );
    }

    return putPlaceholder(escapeHtml(alt || cleanPath));
  });

  // 6b. Convert Standard Markdown Links [label](url) for safe protocols (https, http, mailto, obsidian)
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (fullMatch, label, rawUrl) => {
    const cleanUrl = rawUrl.trim().replace(/^<|>$/g, "");
    if (SAFE_LINK_PROTOCOL_REGEX.test(cleanUrl) && !/[\x00-\x1f\x7f]/.test(cleanUrl)) {
      return putPlaceholder(
        `<a class="my-anki-link" href="${escapeHtml(cleanUrl)}">${escapeHtml(
          label.trim() || cleanUrl
        )}</a>`
      );
    }
    return fullMatch;
  });

  // 7. Convert Obsidian Internal Wikilinks [[Target|Alias]] or [[Target]] -> clean text
  text = text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => {
    return alias ? alias.trim() : target.trim();
  });

  // 8. Temporarily protect Anki Cloze delimiters {{c1::...::...}} so their braces/colons stay intact
  // while still allowing inner markdown formatting!
  text = text.replace(
    /\{\{c(\d+)::((?:(?!\{\{)[\s\S])+?)(?:::([^}\n:]+?))?\}\}(?!\})/g,
    (_, num, answer, hint) => {
      const openTok = putPlaceholder(`{{c${num}::`);
      const closeTok = putPlaceholder(hint ? `::${escapeHtml(hint)}}}` : `}}`);
      return `${openTok}${answer}${closeTok}`;
    }
  );

  // Escape remaining raw HTML characters (<, >, &)
  text = escapeHtml(text);

  // 9. Process Block Elements (Tables, Blockquotes/Callouts, Nested Lists) & Inline Formatting
  const applyInlineFormatting = (str) =>
    str
      // Bold + Italic ***text***
      .replace(/\*\*\*([^\n*]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      // Bold **text**
      .replace(/\*\*([^\n*]+)\*\*/g, "<strong>$1</strong>")
      // Italic *text* (non-space boundaries avoid matching `2 * 3 * 4`)
      .replace(/(^|[^*])\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>")
      // Underscore Bold __text__ (word-boundary safe so snake_case_names stay intact)
      .replace(
        /(^|[\s(\[{"'\x00])__([^\s_](?:[^\n_]*?[^\s_])?)__(?=[\s)\]}"'.,!?;:\x00]|$)/g,
        "$1<strong>$2</strong>"
      )
      // Underscore Italic _text_ (word-boundary safe so snake_case_names stay intact)
      .replace(
        /(^|[\s(\[{"'\x00])_([^\s_](?:[^\n_]*?[^\s_])?)_(?=[\s)\]}"'.,!?;:\x00]|$)/g,
        "$1<em>$2</em>"
      )
      // Highlight ==text== (if not converted to cloze)
      .replace(/==([^\n=]+)==/g, "<mark>$1</mark>")
      // Strikethrough ~~text~~
      .replace(/~~([^\n~]+)~~/g, "<del>$1</del>");

  const isTableSeparatorRow = (line) =>
    /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line) ||
    /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line);

  const splitTableRow = (line) => {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) {
      let backslashes = 0;
      for (let idx = trimmed.length - 2; idx >= 0 && trimmed[idx] === "\\"; idx--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) {
        trimmed = trimmed.slice(0, -1);
      }
    }
    const cells = [];
    let current = "";
    for (let idx = 0; idx < trimmed.length; idx++) {
      const ch = trimmed[idx];
      if (ch === "\\" && idx + 1 < trimmed.length && trimmed[idx + 1] === "|") {
        current += "|";
        idx++;
      } else if (ch === "|") {
        cells.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };

  const lines = text.split("\n");
  const outLines = [];
  const listStack = [];

  const closeTopList = () => {
    const popped = listStack.pop();
    if (popped) outLines.push(`</${popped.tag}>`);
  };
  const closeAllLists = () => {
    while (listStack.length > 0) closeTopList();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 9a. Markdown Table
    if (
      i + 1 < lines.length &&
      line.includes("|") &&
      isTableSeparatorRow(lines[i + 1])
    ) {
      closeAllLists();
      const headers = splitTableRow(line);
      const headerHtml = `<thead><tr>${headers
        .map((h) => `<th>${applyInlineFormatting(h)}</th>`)
        .join("")}</tr></thead>`;

      i += 2;
      const bodyRows = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        lines[i].includes("|") &&
        !/^\s*&gt;/.test(lines[i]) &&
        !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])
      ) {
        const cells = splitTableRow(lines[i]);
        bodyRows.push(
          `<tr>${cells.map((c) => `<td>${applyInlineFormatting(c)}</td>`).join("")}</tr>`
        );
        i++;
      }
      i--;

      const bodyHtml = bodyRows.length > 0 ? `<tbody>${bodyRows.join("")}</tbody>` : "";
      outLines.push(`<table class="my-anki-table">${headerHtml}${bodyHtml}</table>`);
      continue;
    }

    // 9b. Blockquote & Obsidian Callout (`>` was escaped to `&gt;`)
    if (/^\s*&gt;\s?(.*)$/.test(line)) {
      closeAllLists();
      const quoteLines = [];
      while (i < lines.length) {
        const qm = lines[i].match(/^\s*&gt;\s?(.*)$/);
        if (!qm) break;
        quoteLines.push(qm[1]);
        i++;
      }
      i--;

      const calloutMatch = quoteLines[0].match(/^\[!([a-zA-Z0-9_-]+)\][+-]?\s*(.*)$/);
      if (calloutMatch) {
        const calloutType = calloutMatch[1].toLowerCase();
        const rawTitle = calloutMatch[2].trim();
        const calloutTitle =
          rawTitle || calloutType[0].toUpperCase() + calloutType.slice(1);
        const bodyLines = quoteLines.slice(1).map((l) => applyInlineFormatting(l));
        const bodyHtml = bodyLines.join("<br>");
        outLines.push(
          `<div class="my-anki-callout my-anki-callout-${escapeHtml(
            calloutType
          )}"><div class="my-anki-callout-title">${applyInlineFormatting(
            calloutTitle
          )}</div>${bodyHtml ? `<div class="my-anki-callout-body">${bodyHtml}</div>` : ""}</div>`
        );
      } else {
        outLines.push(
          `<blockquote class="my-anki-blockquote">${quoteLines
            .map((l) => applyInlineFormatting(l))
            .join("<br>")}</blockquote>`
        );
      }
      continue;
    }

    // 9c. Nested Unordered / Ordered Lists
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    const olMatch = line.match(/^(\s*)\d+\.\s+(.+)$/);

    if (ulMatch || olMatch) {
      const tag = ulMatch ? "ul" : "ol";
      const ws = (ulMatch ? ulMatch[1] : olMatch[1]) || "";
      const indent = ws.replace(/\t/g, "  ").length;
      const itemText = ulMatch ? ulMatch[2] : olMatch[2];

      while (
        listStack.length > 0 &&
        (indent < listStack[listStack.length - 1].indent ||
          (indent === listStack[listStack.length - 1].indent &&
            tag !== listStack[listStack.length - 1].tag))
      ) {
        closeTopList();
      }
      if (listStack.length === 0 || indent > listStack[listStack.length - 1].indent) {
        outLines.push(`<${tag}>`);
        listStack.push({ tag, indent });
      }
      outLines.push(`<li>${applyInlineFormatting(itemText)}</li>`);
    } else {
      closeAllLists();
      outLines.push(applyInlineFormatting(line));
    }
  }
  closeAllLists();

  // Join lines with <br>, avoiding extra <br> right around block elements
  let joined = "";
  for (let i = 0; i < outLines.length; i++) {
    const curr = outLines[i];
    const prev = i > 0 ? outLines[i - 1] : null;

    const isBlockLine = (s) =>
      /^<\/?(?:ul|ol|li)>$/.test(s) ||
      /^<li>[\s\S]*<\/li>$/.test(s) ||
      /^<table class="my-anki-table">[\s\S]*<\/table>$/.test(s) ||
      /^<blockquote class="my-anki-blockquote">[\s\S]*<\/blockquote>$/.test(s) ||
      /^<div class="my-anki-callout\b[\s\S]*<\/div>$/.test(s);

    if (i > 0) {
      if (isBlockLine(curr) || isBlockLine(prev)) {
        joined += curr;
      } else {
        joined += "<br>" + curr;
      }
    } else {
      joined += curr;
    }
  }

  // Restore placeholders (may be nested one level for cloze + inline code/math)
  let prevJoined = "";
  let restorePass = 0;
  while (
    prevJoined !== joined &&
    joined.includes("\x00HTML_PLACEHOLDER_") &&
    restorePass < 10
  ) {
    prevJoined = joined;
    restorePass++;
    joined = joined.replace(/\x00HTML_PLACEHOLDER_(\d+)\x00/g, (_, idx) => {
      const n = Number(idx);
      return n >= 0 && n < placeholders.length ? placeholders[n] : "";
    });
  }

  // Clean up redundant <br> directly after block-level code blocks
  joined = joined
    .replace(/(<\/div>)<br>/g, "$1")
    .replace(/<br>(<div class="my-anki-code-block">)/g, "$1");

  return {
    html: joined,
    mediaRefs: Array.from(new Set(mediaRefs))
  };
}

/**
 * Build an Obsidian URI link (`obsidian://open?vault=...&file=...`) for the card footer.
 * @param {string} vaultName
 * @param {string} notePath
 * @returns {string}
 */
function buildObsidianSourceLink(vaultName, notePath) {
  if (!vaultName || !notePath) return "";
  const encodedVault = encodeURIComponent(vaultName);
  const encodedFile = encodeURIComponent(notePath);
  const displayFile = escapeHtml(notePath.replace(/\.md$/i, ""));
  return `<a class="my-anki-source-link" href="obsidian://open?vault=${encodedVault}&file=${encodedFile}">Obsidian: ${displayFile}</a>`;
}

module.exports = {
  SAFE_DATA_IMAGE_URI_REGEX,
  escapeHtml,
  formatMarkdownForAnki,
  buildObsidianSourceLink
};
