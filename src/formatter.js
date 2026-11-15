/**
 * Markdown -> Anki HTML Formatter & Media Link Extractor
 *
 * Converts Obsidian Markdown (including code blocks, LaTeX math, Cloze syntax,
 * wikilinks, images/audio, lists, and formatting) into clean HTML for Anki.
 */

const MEDIA_IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?)$/i;
const MEDIA_AUDIO_EXT_REGEX = /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i;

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

  let text = String(markdown).replace(/\r\n/g, "\n").trim();

  // 1. Protect Fenced Code Blocks (```lang ... ``` or ~~~lang ... ~~~)
  text = text.replace(
    /^\s*(`{3,}|~{3,})\s*([^\n]*)\n([\s\S]*?)\n\s*\1\s*$/gm,
    (_, _fence, lang, code) => {
      const cleanLang = String(lang || "").trim().toLowerCase();
      const langClass = cleanLang ? ` class="language-${escapeHtml(cleanLang)}"` : "";
      const langBadge = cleanLang
        ? `<div class="my-anki-code-lang">${escapeHtml(cleanLang)}</div>`
        : "";
      return putPlaceholder(
        `<div class="my-anki-code-block">${langBadge}<pre><code${langClass}>${escapeHtml(
          code
        )}</code></pre></div>`
      );
    }
  );

  // 2. Protect Inline Code (`...` and ``...``)
  text = text.replace(/(`+)([^\n]*?[^`\n])\1(?!`)/g, (_, _ticks, code) => {
    return putPlaceholder(`<code class="my-anki-inline-code">${escapeHtml(code)}</code>`);
  });

  // 3. Protect Block Math ($$ ... $$) -> Anki MathJax \[ ... \]
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, math) => {
    return putPlaceholder(`\\[${escapeHtml(math.trim())}\\]`);
  });

  // 4. Protect Inline Math ($ ... $) -> Anki MathJax \( ... \)
  text = text.replace(/(^|[^\\$])\$([^\n$]+?)\$/g, (_, prefix, math) => {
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
      return putPlaceholder(`[sound:${fileName}]`);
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
    const cleanUrl = rawUrl.trim();
    if (/^(?:https?:|data:)/i.test(cleanUrl)) {
      return putPlaceholder(
        `<img src="${escapeHtml(cleanUrl)}" alt="${escapeHtml(alt)}">`
      );
    }
    const decoded = safeDecodeURIComponent(cleanUrl).replace(/\\/g, "/");
    const cleanPath = decoded.split("#")[0].split("?")[0].trim();
    const fileName = cleanPath.split("/").pop().toLowerCase();

    if (MEDIA_AUDIO_EXT_REGEX.test(fileName)) {
      mediaRefs.push(cleanPath);
      return putPlaceholder(`[sound:${fileName}]`);
    }

    if (cleanPath && MEDIA_IMAGE_EXT_REGEX.test(fileName)) {
      mediaRefs.push(cleanPath);
      return putPlaceholder(
        `<img src="${escapeHtml(fileName)}" alt="${escapeHtml(alt)}">`
      );
    }

    return putPlaceholder(escapeHtml(alt || cleanPath));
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

  // 9. Inline Markdown Formatting
  // Bold + Italic ***text***
  text = text.replace(/\*\*\*([^\n*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  // Bold **text**
  text = text.replace(/\*\*([^\n*]+)\*\*/g, "<strong>$1</strong>");
  // Italic *text*
  text = text.replace(/(^|[^*])\*([^\n*]+)\*(?!\*)/g, "$1<em>$2</em>");
  // Highlight ==text== (if not converted to cloze)
  text = text.replace(/==([^\n=]+)==/g, "<mark>$1</mark>");
  // Strikethrough ~~text~~
  text = text.replace(/~~([^\n~]+)~~/g, "<del>$1</del>");

  // 10. Process Lists & Line Breaks line by line
  const lines = text.split("\n");
  const outLines = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      outLines.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      outLines.push("</ol>");
      inOl = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);

    if (ulMatch) {
      if (inOl) {
        outLines.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        outLines.push("<ul>");
        inUl = true;
      }
      outLines.push(`<li>${ulMatch[1]}</li>`);
    } else if (olMatch) {
      if (inUl) {
        outLines.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        outLines.push("<ol>");
        inOl = true;
      }
      outLines.push(`<li>${olMatch[1]}</li>`);
    } else {
      closeLists();
      outLines.push(line);
    }
  }
  closeLists();

  // Join non-list lines with <br>, avoiding extra <br> right around <ul>/<ol>/<li> or code block placeholders
  let joined = "";
  for (let i = 0; i < outLines.length; i++) {
    const curr = outLines[i];
    const prev = i > 0 ? outLines[i - 1] : null;

    const isListLine = (s) =>
      /^<\/?(?:ul|ol|li)>$/.test(s) || /^<li>[\s\S]*<\/li>$/.test(s);

    if (i > 0) {
      if (isListLine(curr) || isListLine(prev)) {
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
  while (prevJoined !== joined && joined.includes("\x00HTML_PLACEHOLDER_")) {
    prevJoined = joined;
    joined = joined.replace(
      /\x00HTML_PLACEHOLDER_(\d+)\x00/g,
      (_, idx) => placeholders[Number(idx)]
    );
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
  escapeHtml,
  formatMarkdownForAnki,
  buildObsidianSourceLink
};
