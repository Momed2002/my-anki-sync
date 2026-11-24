/**
 * Deck Resolution & Note Filtering Logic
 */

/**
 * Normalize a tag string to always start with '#' and be lowercase for comparison.
 * @param {string} tag
 * @returns {string}
 */
function normalizeTag(tag) {
  const trimmed = String(tag || "").trim();
  if (!trimmed) return "";
  return (trimmed.startsWith("#") ? trimmed : `#${trimmed}`).toLowerCase();
}

/**
 * Normalize any user-written deck string into Anki's `Subdeck::Child` format.
 * Supports separators: `::`, `/`, `->`, `>`
 * Example:
 *   "3. Semester / Verteilte-Systeme 1" -> "3. Semester::Verteilte-Systeme 1"
 *   "3. Semester -> Verteilte-Systeme 1" -> "3. Semester::Verteilte-Systeme 1"
 *
 * @param {string} rawDeck
 * @param {string[]} [prefixParts]
 * @returns {string}
 */
function unwrapMatchingQuotes(str) {
  const s = String(str || "").trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch (_) {}
    return null;
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    const inner = s.slice(1, -1);
    if (!/(?:^|[^'])'(?:[^']|$)/.test(inner)) {
      return inner.replace(/''/g, "'");
    }
    return null;
  }
  return s;
}

function normalizeDeckString(rawDeck, prefixParts = []) {
  let cleaned = String(rawDeck || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[\r\n\x00]+/g, " ")
    .trim();
  const unwrapped = unwrapMatchingQuotes(cleaned);
  if (unwrapped !== null) {
    cleaned = unwrapped.trim();
  }
  if (!cleaned) return "";

  const parts = cleaned
    .split(/::|\s*->\s*|\s*\/\s*|\s*>\s*/)
    .map((s) => {
      const t = s.trim();
      const partUnwrapped = unwrapMatchingQuotes(t);
      return (partUnwrapped !== null ? partUnwrapped : t).trim();
    })
    .filter(Boolean);

  return [...prefixParts, ...parts].join("::");
}

/**
 * Extract a subtag deck from a tag like `#anki/3._Semester/Verteilte-Systeme_1` or `#deck/BWL`.
 * @param {string} rawTag
 * @param {object} settings
 * @returns {string | null}
 */
function extractDeckFromTag(rawTag, settings) {
  if (!rawTag) return null;
  const trimmed = String(rawTag).trim();
  const normalizedTrimmed = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  const lower = normalizeTag(normalizedTrimmed);

  const baseTags = [
    ...(settings.flashcardTags || []).map(normalizeTag),
    "#deck",
    "#kategorie"
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const baseTag of baseTags) {
    if (lower.startsWith(baseTag + "/")) {
      const subPath = normalizedTrimmed.slice(baseTag.length + 1);
      const subParts = subPath
        .split("/")
        .map((s) => {
          const clean = s.trim();
          return settings.convertTagUnderscoresToSpaces !== false
            ? clean.replace(/_/g, " ")
            : clean;
        })
        .filter(Boolean);

      if (subParts.length > 0) {
        return subParts.join("::");
      }
    }
  }

  return null;
}

/**
 * Resolve the target Anki deck name for a given note path and metadata.
 *
 * Priority:
 * 1. Inline or Frontmatter explicit deck (`deck: ...`, `kategorie: ...`, `anki-deck: ...`)
 * 2. Tag hierarchy (`#anki/Deck/Subdeck`, `#flashcards/Deck/Subdeck`, `#deck/Deck/Subdeck`)
 * 3. Folder structure (only if `deckMode === "folder"` or `folderBasedDecks === true`)
 * 4. Fallback `defaultDeck` (e.g. "Default")
 *
 * @param {string} notePath Relative path inside the vault
 * @param {object} settings Plugin settings
 * @param {object} [noteMeta] Optional { frontmatterDeck, inlineDeck, matchedFlashcardTag, allTags }
 * @returns {string} Resolved Anki deck name
 */
function resolveDeckName(notePath, settings, noteMeta = {}) {
  const prefixParts = [];
  if (settings.deckPrefix && String(settings.deckPrefix).trim()) {
    const cleanPrefix = String(settings.deckPrefix)
      .trim()
      .split(/::|\//)
      .map((s) => s.trim())
      .filter(Boolean);
    prefixParts.push(...cleanPrefix);
  }

  // 1. Inline deck directive (e.g. `deck: 3. Semester / Verteilte-Systeme 1`)
  if (noteMeta && noteMeta.inlineDeck && String(noteMeta.inlineDeck).trim()) {
    const normalized = normalizeDeckString(noteMeta.inlineDeck, prefixParts);
    if (normalized) return normalized;
  }

  // 2. Explicit YAML frontmatter (`deck:`, `kategorie:`, `anki-deck:`)
  if (noteMeta && noteMeta.frontmatterDeck && String(noteMeta.frontmatterDeck).trim()) {
    const normalized = normalizeDeckString(noteMeta.frontmatterDeck, prefixParts);
    if (normalized) return normalized;
  }

  // 3. Subtag deck (e.g. `#anki/3._Semester/Verteilte_Systeme_1` or `#deck/Web_2`)
  const candidateTags = [
    ...(noteMeta?.allTags || []),
    ...(noteMeta?.matchedFlashcardTag ? [noteMeta.matchedFlashcardTag] : [])
  ];
  for (const tag of candidateTags) {
    const tagDeck = extractDeckFromTag(tag, settings);
    if (tagDeck) {
      return [...prefixParts, ...tagDeck.split("::")].join("::");
    }
  }

  // 4. Optional Folder-based deck calculation (when enabled by user)
  const useFolders =
    settings.deckMode === "folder" || Boolean(settings.folderBasedDecks);

  if (useFolders) {
    const normalizedPath = String(notePath || "").replace(/\\/g, "/");
    const segments = normalizedPath.split("/").filter(Boolean);
    const fileName = segments.length > 0 ? segments.pop() : "";
    const noteBasename = fileName.replace(/\.md$/i, "");

    const stopSet = new Set(
      (settings.stopFolderNames || [])
        .map((name) => String(name || "").trim().toLowerCase())
        .filter(Boolean)
    );

    const mode = settings.folderStopMode || "stop";
    const selectedFolders = [];

    for (const folder of segments) {
      const folderTrimmed = folder.trim();
      const isStopFolder = stopSet.has(folderTrimmed.toLowerCase());

      if (isStopFolder) {
        if (mode === "stop") {
          break;
        } else if (mode === "skip") {
          continue;
        }
      }

      selectedFolders.push(folderTrimmed);
    }

    const maxDepth = Number(settings.maxFolderDepth) || 0;
    const depthLimitedFolders =
      maxDepth > 0 ? selectedFolders.slice(0, maxDepth) : selectedFolders;

    const finalParts = [...prefixParts, ...depthLimitedFolders];

    if (settings.useNoteTitleAsSubdeck && noteBasename) {
      finalParts.push(noteBasename);
    }

    if (finalParts.length > 0) {
      return finalParts.join("::");
    }
  }

  // 5. Fallback to defaultDeck
  const fallback = String(settings.defaultDeck || "Default").trim() || "Default";
  if (prefixParts.length > 0 && (fallback === "Default" || fallback === "Standard")) {
    return prefixParts.join("::");
  }
  return prefixParts.length > 0 ? [...prefixParts, fallback].join("::") : fallback;
}

/**
 * Check if a file path is inside one of the ignored folders.
 * @param {string} notePath
 * @param {object} settings
 * @returns {boolean}
 */
function isPathIgnored(notePath, settings) {
  const normalizedPath = String(notePath || "").replace(/\\/g, "/");
  if (normalizedPath.endsWith(".excalidraw.md")) {
    return true;
  }

  const segments = normalizedPath.split("/").filter(Boolean);
  const folderSegments = segments.slice(0, -1);
  const ignoredList = (settings.ignoredFolders || [])
    .map((f) => String(f || "").trim())
    .filter(Boolean);

  for (const ignored of ignoredList) {
    const ignoredLower = ignored
      .toLowerCase()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    if (!ignoredLower) continue;
    if (
      normalizedPath.toLowerCase().startsWith(ignoredLower + "/") ||
      folderSegments.some((seg) => seg.toLowerCase() === ignoredLower)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Determine whether a note should be scanned for flashcards based on its path and extracted tags.
 * Also considers a note eligible if it contains an explicit `deck:` / `kategorie:` declaration!
 *
 * @param {string} notePath
 * @param {string[]} noteTags
 * @param {object} settings
 * @param {object} [extraMeta] Optional { hasExplicitDeck: boolean }
 * @returns {{ eligible: boolean, matchedTag: string | null }}
 */
function checkNoteEligibility(notePath, noteTags, settings, extraMeta = {}) {
  if (isPathIgnored(notePath, settings)) {
    return { eligible: false, matchedTag: null };
  }

  const normalizedNoteTags = (noteTags || []).map(normalizeTag).filter(Boolean);

  // Check ignored tags first
  const ignoredTags = (settings.ignoredTags || []).map(normalizeTag).filter(Boolean);
  for (const noteTag of normalizedNoteTags) {
    if (ignoredTags.some((ig) => noteTag === ig || noteTag.startsWith(ig + "/"))) {
      return { eligible: false, matchedTag: null };
    }
  }

  if (settings.scanMode === "all") {
    return { eligible: true, matchedTag: null };
  }

  if (extraMeta && extraMeta.hasExplicitDeck) {
    return { eligible: true, matchedTag: null };
  }

  const requiredTags = (settings.flashcardTags || []).map(normalizeTag).filter(Boolean);
  if (requiredTags.length === 0) {
    return { eligible: true, matchedTag: null };
  }

  for (let i = 0; i < normalizedNoteTags.length; i++) {
    const noteTag = normalizedNoteTags[i];
    for (const reqTag of requiredTags) {
      if (noteTag === reqTag || noteTag.startsWith(reqTag + "/")) {
        return { eligible: true, matchedTag: noteTags[i] };
      }
    }
  }

  // Also check if user used #deck/... or #kategorie/...
  for (let i = 0; i < normalizedNoteTags.length; i++) {
    const noteTag = normalizedNoteTags[i];
    if (noteTag.startsWith("#deck/") || noteTag.startsWith("#kategorie/")) {
      return { eligible: true, matchedTag: noteTags[i] };
    }
  }

  return { eligible: false, matchedTag: null };
}

module.exports = {
  normalizeTag,
  normalizeDeckString,
  extractDeckFromTag,
  resolveDeckName,
  isPathIgnored,
  checkNoteEligibility
};
