/**
 * AnkiConnect Client, Native Image Occlusion & Mobile/Homeserver Synchronization Engine
 */

const {
  parseNote,
  applyAnkiIdsToNoteContent,
  stripAnkiCommentsFromContent,
  extractCommentIdsFromContent,
  safeDecodeURIComponent,
  ANKI_ID_COMMENT_REGEX
} = require("./parser");
const { formatMarkdownForAnki, buildObsidianSourceLink, escapeHtml } = require("./formatter");

const CARD_CSS = `
#image-occlusion-canvas {
  --inactive-shape-color: #ffeba2;
  --active-shape-color: #ff8e8e;
  --inactive-shape-border: 1px #212121;
  --active-shape-border: 1px #212121;
  --highlight-shape-color: #ff8e8e00;
  --highlight-shape-border: 1px #ff8e8e;
}
.card {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  font-size: 18px;
  line-height: 1.55;
  text-align: left;
  color: #1f2328;
  background-color: #ffffff;
  padding: 20px;
  max-width: 760px;
  margin: 0 auto;
}
.nightMode.card, .night_mode.card {
  color: #e6edf3;
  background-color: #161b22;
}
.my-anki-context {
  font-size: 12px;
  color: #656d76;
  margin-bottom: 12px;
  padding-bottom: 6px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.25);
  font-weight: 500;
}
.nightMode .my-anki-context, .night_mode .my-anki-context {
  color: #8b949e;
}
.my-anki-io-header {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 10px;
  text-align: center;
}
.my-anki-front, .my-anki-back {
  margin: 10px 0;
}
hr#answer {
  border: none;
  border-top: 1px solid rgba(128, 128, 128, 0.35);
  margin: 18px 0;
}
.my-anki-code-block {
  position: relative;
  margin: 10px 0;
  border-radius: 6px;
  background: #f6f8fa;
  border: 1px solid rgba(128, 128, 128, 0.2);
  overflow-x: auto;
}
.nightMode .my-anki-code-block, .night_mode .my-anki-code-block {
  background: #0d1117;
  border-color: #30363d;
}
.my-anki-code-lang {
  font-size: 11px;
  text-transform: uppercase;
  color: #656d76;
  padding: 4px 10px 0 10px;
  font-family: monospace;
}
.my-anki-code-block pre {
  margin: 0;
  padding: 10px 12px;
  font-family: "JetBrains Mono", "Fira Code", Consolas, monospace;
  font-size: 14px;
  line-height: 1.45;
}
.my-anki-inline-code {
  font-family: "JetBrains Mono", "Fira Code", Consolas, monospace;
  font-size: 0.9em;
  background: rgba(175, 184, 193, 0.2);
  padding: 2px 5px;
  border-radius: 4px;
}
.cloze {
  font-weight: 700;
  color: #0969da;
}
.nightMode .cloze, .night_mode .cloze {
  color: #58a6ff;
}
mark {
  background-color: #fff8c5;
  color: #1f2328;
  padding: 1px 4px;
  border-radius: 3px;
}
.my-anki-footer {
  margin-top: 22px;
  padding-top: 8px;
  border-top: 1px dashed rgba(128, 128, 128, 0.2);
  font-size: 11px;
  color: #8b949e;
}
.my-anki-source-link {
  color: #0969da;
  text-decoration: none;
}
.nightMode .my-anki-source-link, .night_mode .my-anki-source-link {
  color: #58a6ff;
}
img {
  max-width: 100%;
  height: auto;
  border-radius: 4px;
}
`;

function getModelDefinitions(settings) {
  const basicName = settings.basicModelName || "My-Anki Basic";
  const reversedName = settings.reversedModelName || "My-Anki Reversed";
  const clozeName = settings.clozeModelName || "My-Anki Cloze";
  const occlusionName = settings.occlusionModelName || "My-Anki Image Occlusion";

  const frontTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
<div class="my-anki-front">{{Front}}</div>`;

  const backTemplate = `{{FrontSide}}
<hr id="answer">
<div class="my-anki-back">{{Back}}</div>
{{#Source}}<div class="my-anki-footer">{{Source}}</div>{{/Source}}`;

  const revFrontTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
<div class="my-anki-front">{{Back}}</div>`;

  const revBackTemplate = `{{FrontSide}}
<hr id="answer">
<div class="my-anki-back">{{Front}}</div>
{{#Source}}<div class="my-anki-footer">{{Source}}</div>{{/Source}}`;

  const clozeFrontTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
<div class="my-anki-front">{{cloze:Text}}</div>`;

  const clozeBackTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
<div class="my-anki-front">{{cloze:Text}}</div>
{{#Extra}}<hr id="answer"><div class="my-anki-back">{{Extra}}</div>{{/Extra}}
{{#Source}}<div class="my-anki-footer">{{Source}}</div>{{/Source}}`;

  const ioFrontTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
{{#Header}}<div class="my-anki-io-header">{{Header}}</div>{{/Header}}
<div style="display: none">{{cloze:Occlusion}}</div>
<div id="err"></div>
<div id="image-occlusion-container" style="text-align: center;">
    {{Image}}
    <canvas id="image-occlusion-canvas"></canvas>
</div>
<script>
try {
    anki.imageOcclusion.setup();
} catch (exc) {
    document.getElementById("err").innerHTML = "Fehler beim Laden der Bildverdeckung: " + exc;
}
</script>`;

  const ioBackTemplate = `{{#Context}}<div class="my-anki-context">{{Context}}</div>{{/Context}}
{{#Header}}<div class="my-anki-io-header">{{Header}}</div>{{/Header}}
<div style="display: none">{{cloze:Occlusion}}</div>
<div id="err"></div>
<div id="image-occlusion-container" style="text-align: center;">
    {{Image}}
    <canvas id="image-occlusion-canvas"></canvas>
</div>
<script>
try {
    anki.imageOcclusion.setup();
} catch (exc) {
    document.getElementById("err").innerHTML = "Fehler beim Laden der Bildverdeckung: " + exc;
}
</script>
<div style="text-align: center; margin-top: 8px;"><button id="toggle">Verdeckungen ein-/ausschalten</button></div>
{{#Back Extra}}<hr id="answer"><div class="my-anki-back">{{Back Extra}}</div>{{/Back Extra}}
{{#Source}}<div class="my-anki-footer">{{Source}}</div>{{/Source}}`;

  return [
    {
      modelName: basicName,
      inOrderFields: ["Front", "Back", "Context", "Source"],
      css: CARD_CSS,
      isCloze: false,
      cardTemplates: [
        {
          Name: "Card 1",
          Front: frontTemplate,
          Back: backTemplate
        }
      ]
    },
    {
      modelName: reversedName,
      inOrderFields: ["Front", "Back", "Context", "Source"],
      css: CARD_CSS,
      isCloze: false,
      cardTemplates: [
        {
          Name: "Card 1 (Front -> Back)",
          Front: frontTemplate,
          Back: backTemplate
        },
        {
          Name: "Card 2 (Back -> Front)",
          Front: revFrontTemplate,
          Back: revBackTemplate
        }
      ]
    },
    {
      modelName: clozeName,
      inOrderFields: ["Text", "Extra", "Context", "Source"],
      css: CARD_CSS,
      isCloze: true,
      cardTemplates: [
        {
          Name: "Cloze",
          Front: clozeFrontTemplate,
          Back: clozeBackTemplate
        }
      ]
    },
    {
      modelName: occlusionName,
      inOrderFields: ["Occlusion", "Image", "Header", "Back Extra", "Context", "Source"],
      css: CARD_CSS,
      isCloze: true,
      cardTemplates: [
        {
          Name: "Image Occlusion",
          Front: ioFrontTemplate,
          Back: ioBackTemplate
        }
      ]
    }
  ];
}

/**
 * Normalize an IP address or host string (e.g. "192.168.178.50" or "192.168.178.50:8765")
 * into a full AnkiConnect URL ("http://192.168.178.50:8765").
 *
 * @param {string} rawIpOrUrl
 * @returns {string}
 */
function normalizeHostToAnkiUrl(rawIpOrUrl) {
  const trimmed = String(rawIpOrUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";

  let withProtocol = trimmed;
  if (!/^https?:\/\//i.test(withProtocol)) {
    withProtocol = `http://${withProtocol}`;
  }

  // Add default port :8765 if no port is specified
  try {
    const parsed = new URL(withProtocol);
    if (!parsed.port && parsed.protocol === "http:") {
      parsed.port = "8765";
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch (_) {
    if (!/:\d+$/.test(withProtocol)) {
      return `${withProtocol}:8765`;
    }
    return withProtocol;
  }
}

/**
 * Resolve the effective AnkiConnect endpoint URL based on desktop/mobile platform and settings.
 *
 * @param {object} settings
 * @param {boolean} [isMobilePlatform]
 * @returns {string}
 */
function resolveAnkiConnectUrl(settings, isMobilePlatform = false) {
  const mobileIp = String(settings.mobileServerIp || "").trim();

  if (
    mobileIp &&
    (isMobilePlatform ||
      settings.syncTarget === "homeserver" ||
      settings.syncTarget === "ankidroid" ||
      settings.syncTarget === "ankimobile")
  ) {
    return normalizeHostToAnkiUrl(mobileIp);
  }

  if (settings.syncTarget === "ankidroid" && !mobileIp) {
    // AnkiDroid local AnkiConnect add-on default
    return "http://127.0.0.1:8765";
  }

  return normalizeHostToAnkiUrl(settings.ankiConnectUrl || "http://127.0.0.1:8765");
}

/**
 * Build an AnkiMobile (iOS/iPadOS) URL scheme (`anki://x-callback-url/addnote?...`)
 * for adding a card directly on an iPad when no AnkiConnect server is used.
 *
 * @param {object} payload Output of buildAnkiNotePayload
 * @param {object} settings
 * @returns {string}
 */
function buildAnkiMobileUrlScheme(payload, settings) {
  const params = new URLSearchParams();
  if (settings.ankiMobileProfile) {
    params.set("profile", settings.ankiMobileProfile);
  }
  params.set("deck", payload.deckName);

  if (payload.modelName === (settings.clozeModelName || "My-Anki Cloze")) {
    params.set("type", "Cloze");
    params.set("fldText", payload.fields.Text || "");
    if (payload.fields.Extra) params.set("fldExtra", payload.fields.Extra);
  } else {
    params.set("type", "Basic");
    params.set("fldFront", payload.fields.Front || payload.fields.Header || "");
    params.set("fldBack", payload.fields.Back || payload.fields["Back Extra"] || "");
  }

  if (Array.isArray(payload.tags) && payload.tags.length > 0) {
    params.set("tags", payload.tags.join(" "));
  }

  return `anki://x-callback-url/addnote?${params.toString()}`;
}

class AnkiConnectClient {
  /**
   * @param {object} settings
   * @param {Function} [httpTransport] Optional custom HTTP function(url, bodyString) -> Promise<object>
   * @param {boolean} [isMobilePlatform]
   */
  constructor(settings, httpTransport = null, isMobilePlatform = false) {
    this.settings = settings;
    this.httpTransport = httpTransport;
    this.isMobilePlatform = isMobilePlatform;
  }

  getEndpointUrl() {
    return resolveAnkiConnectUrl(this.settings, this.isMobilePlatform);
  }

  async invoke(action, params = {}) {
    const url = this.getEndpointUrl();
    const payload = {
      action,
      version: 6,
      params
    };
    if (this.settings.ankiConnectApiKey) {
      payload.key = this.settings.ankiConnectApiKey;
    }

    const bodyStr = JSON.stringify(payload);
    let responseData;

    try {
      if (this.httpTransport) {
        responseData = await this.httpTransport(url, bodyStr);
      } else {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: bodyStr
        });
        responseData = await res.json();
      }
    } catch (err) {
      throw new Error(
        `Verbindung zu AnkiConnect (${url}) fehlgeschlagen. (${err.message})`
      );
    }

    if (!responseData || typeof responseData !== "object") {
      throw new Error(`Ungültige Antwort von AnkiConnect bei Aktion "${action}".`);
    }

    if (responseData.error) {
      throw new Error(`AnkiConnect Fehler (${action}): ${responseData.error}`);
    }

    return responseData.result;
  }

  async version() {
    return this.invoke("version");
  }

  async deckNames() {
    return this.invoke("deckNames");
  }

  async createDeck(deck) {
    return this.invoke("createDeck", { deck });
  }

  async modelNames() {
    return this.invoke("modelNames");
  }

  async createModel(modelDef) {
    return this.invoke("createModel", modelDef);
  }

  async ensureModels() {
    const names = await this.modelNames();
    const existing = new Set(Array.isArray(names) ? names : []);
    const defs = getModelDefinitions(this.settings);
    for (const def of defs) {
      if (!existing.has(def.modelName)) {
        await this.createModel(def);
        existing.add(def.modelName);
      }
    }
  }

  async notesInfo(notes) {
    if (!notes || notes.length === 0) return [];
    return this.invoke("notesInfo", { notes });
  }

  async addNote(note) {
    return this.invoke("addNote", {
      note: {
        ...note,
        options: {
          allowDuplicate: true
        }
      }
    });
  }

  async updateNoteFields(id, fields) {
    return this.invoke("updateNoteFields", {
      note: {
        id,
        fields
      }
    });
  }

  async deleteNotes(notes) {
    if (!notes || notes.length === 0) return;
    return this.invoke("deleteNotes", { notes });
  }

  async addTags(notes, tags) {
    if (!notes || notes.length === 0 || !tags) return;
    return this.invoke("addTags", { notes, tags });
  }

  async changeDeck(cards, deck) {
    if (!cards || cards.length === 0) return;
    return this.invoke("changeDeck", { cards, deck });
  }

  async storeMediaFile(filename, dataBase64) {
    return this.invoke("storeMediaFile", {
      filename,
      data: dataBase64
    });
  }
}

/**
 * Build the Anki modelName, fields, and tags for a parsed card (Basic, Reversed, Cloze, or Image Occlusion).
 */
function buildAnkiNotePayload(card, noteTags, vaultName, notePath, settings) {
  const contextHtml =
    settings.includeHeadingContext && card.context
      ? escapeHtml(card.context)
      : "";

  const sourceHtml = settings.includeObsidianLink
    ? buildObsidianSourceLink(vaultName, notePath)
    : "";

  let modelName;
  let fields;
  let mediaRefs = [];

  if (card.type === "occlusion" && card.occlusion) {
    modelName = settings.occlusionModelName || "My-Anki Image Occlusion";
    const cleanOccRef = safeDecodeURIComponent(card.occlusion.imageRef)
      .replace(/\\/g, "/")
      .split("#")[0]
      .split("?")[0]
      .trim();
    const imageFileName = cleanOccRef.split("/").pop().toLowerCase();
    mediaRefs = cleanOccRef ? [cleanOccRef] : [];

    const headerFormatted = formatMarkdownForAnki(card.occlusion.header || "");
    const extraFormatted = formatMarkdownForAnki(card.occlusion.extra || "");
    mediaRefs.push(...headerFormatted.mediaRefs, ...extraFormatted.mediaRefs);
    mediaRefs = Array.from(new Set(mediaRefs));

    fields = {
      Occlusion: card.occlusion.ankiOcclusionText,
      Image: `<img src="${escapeHtml(imageFileName)}">`,
      Header: headerFormatted.html,
      "Back Extra": extraFormatted.html,
      Context: contextHtml,
      Source: sourceHtml
    };
  } else {
    const frontFormatted = formatMarkdownForAnki(card.front);
    const backFormatted = formatMarkdownForAnki(card.back);

    mediaRefs = Array.from(
      new Set([...frontFormatted.mediaRefs, ...backFormatted.mediaRefs])
    );

    if (card.type === "cloze") {
      modelName = settings.clozeModelName || "My-Anki Cloze";
      fields = {
        Text: frontFormatted.html,
        Extra: backFormatted.html,
        Context: contextHtml,
        Source: sourceHtml
      };
    } else if (card.type === "reversed") {
      modelName = settings.reversedModelName || "My-Anki Reversed";
      fields = {
        Front: frontFormatted.html,
        Back: backFormatted.html,
        Context: contextHtml,
        Source: sourceHtml
      };
    } else {
      modelName = settings.basicModelName || "My-Anki Basic";
      fields = {
        Front: frontFormatted.html,
        Back: backFormatted.html,
        Context: contextHtml,
        Source: sourceHtml
      };
    }
  }

  const tagSet = new Set(
    (settings.defaultAnkiTags || [])
      .map((t) => String(t || "").trim().replace(/^#/, "").replace(/\s+/g, "_"))
      .filter(Boolean)
  );

  if (settings.syncNoteTagsToAnki && Array.isArray(noteTags)) {
    const excludedPrefixes = [
      ...(settings.flashcardTags || []),
      "deck",
      "kategorie"
    ]
      .map((t) =>
        String(t || "")
          .trim()
          .replace(/^#/, "")
          .replace(/\s+/g, "_")
          .replace(/\/+$/, "")
          .toLowerCase()
      )
      .filter(Boolean);

    for (const rawTag of noteTags) {
      const cleanTag = String(rawTag || "").trim().replace(/^#/, "").replace(/\s+/g, "_");
      if (!cleanTag) continue;
      const lowerTag = cleanTag.toLowerCase();
      const isExcluded = excludedPrefixes.some(
        (prefix) => lowerTag === prefix || lowerTag.startsWith(`${prefix}/`)
      );
      if (!isExcluded) {
        tagSet.add(cleanTag.replace(/\//g, "::"));
      }
    }
  }

  return {
    deckName: card.deckName,
    modelName,
    fields,
    tags: Array.from(tagSet),
    mediaRefs
  };
}

function replaceStoredMediaName(fields, originalFileName, storedName) {
  if (!storedName || storedName === originalFileName) return;
  const srcOrig = `src="${escapeHtml(originalFileName)}"`;
  const srcStored = `src="${escapeHtml(storedName)}"`;
  const soundOrig = `[sound:${originalFileName}]`;
  const soundStored = `[sound:${storedName}]`;
  for (const key of Object.keys(fields)) {
    fields[key] = fields[key]
      .split(soundOrig)
      .join(soundStored)
      .split(srcOrig)
      .join(srcStored);
  }
}

/**
 * Synchronize a single parsed note with Anki via AnkiConnect.
 */
async function syncNoteWithAnki({
  notePath,
  content,
  vaultName,
  settings,
  client,
  forceScan = false,
  resolveMediaBase64 = null,
  writeUpdatedNoteContent = null,
  globalActiveAnkiIds = null,
  globalActiveCardHashes = null,
  otherNoteHashesByPath = null
}) {
  const parsed = parseNote(content, notePath, settings, { forceScan });

  const stats = {
    skipped: !parsed.eligible,
    deckName: parsed.deckName,
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    errors: []
  };

  if (!parsed.eligible) {
    return stats;
  }

  if (!settings.internalCardState) {
    settings.internalCardState = {};
  }
  const previousNoteState = settings.internalCardState[notePath] || {};
  const nextNoteState = {};
  const prevEntries = Object.values(previousNoteState);

  // Deduplicate copy-pasted <!--anki:ID--> comments within the same note
  const cardsByAnkiId = new Map();
  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (card.ankiId) {
      if (!cardsByAnkiId.has(card.ankiId)) {
        cardsByAnkiId.set(card.ankiId, []);
      }
      cardsByAnkiId.get(card.ankiId).push({ card, idx });
    }
  }

  for (const [dupId, group] of cardsByAnkiId.entries()) {
    if (group.length > 1) {
      const prevForId = prevEntries.find((e) => e.ankiId === dupId);
      let keeper = group[0];
      if (prevForId) {
        const hashKeeper = group.find((g) => g.card.hash === prevForId.hash);
        const indexKeeper = group.find((g) => g.idx === prevForId.cardIndex);
        keeper = hashKeeper || indexKeeper || group[0];
      }
      for (const item of group) {
        if (item !== keeper) {
          item.card.ankiId = null;
          item.card._hadDuplicateAnkiId = true;
        }
      }
    }
  }

  // Handle cross-note copy-pasted <!--anki:ID--> vs explicit cross-note moves
  for (const card of parsed.cards) {
    if (card.ankiId && !prevEntries.some((e) => e.ankiId === card.ankiId)) {
      if (globalActiveAnkiIds && globalActiveAnkiIds.has(card.ankiId)) {
        card.ankiId = null;
        card._hadDuplicateAnkiId = true;
      } else {
        for (const [otherPath, otherState] of Object.entries(settings.internalCardState)) {
          if (otherPath === notePath || !otherState) continue;
          for (const [entryKey, entry] of Object.entries(otherState)) {
            if (entry && entry.ankiId === card.ankiId) {
              delete otherState[entryKey];
            }
          }
        }
      }
    }
  }

  const usedStateIds = new Set();
  for (const card of parsed.cards) {
    if (card.ankiId) {
      usedStateIds.add(card.ankiId);
    }
  }

  // Pass 1: Match by exact content hash (prefer same cardIndex if duplicates exist)
  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (!card.ankiId && !card._hadDuplicateAnkiId) {
      const hashMatch =
        prevEntries.find(
          (e) =>
            e.ankiId &&
            !usedStateIds.has(e.ankiId) &&
            e.hash === card.hash &&
            e.cardIndex === idx
        ) ||
        prevEntries.find(
          (e) => e.ankiId && !usedStateIds.has(e.ankiId) && e.hash === card.hash
        );
      if (hashMatch) {
        card.ankiId = hashMatch.ankiId;
        usedStateIds.add(hashMatch.ankiId);
      }
    }
  }

  // Pass 2: Match by same type and identical front OR identical back (survives inserting cards + editing one side)
  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (!card.ankiId && !card._hadDuplicateAnkiId) {
      const isSideMatch = (e) =>
        e.ankiId &&
        !usedStateIds.has(e.ankiId) &&
        e.type === card.type &&
        ((e.front && e.front === card.front) || (e.back && e.back === card.back));

      const sideMatch =
        prevEntries.find((e) => isSideMatch(e) && e.cardIndex === idx) ||
        prevEntries.find(isSideMatch);
      if (sideMatch) {
        card.ankiId = sideMatch.ankiId;
        usedStateIds.add(sideMatch.ankiId);
      }
    }
  }

  // Pass 3: Fallback match by cardIndex and type
  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (!card.ankiId && !card._hadDuplicateAnkiId) {
      const posMatch = prevEntries.find(
        (e) =>
          e.ankiId &&
          !usedStateIds.has(e.ankiId) &&
          e.cardIndex === idx &&
          e.type === card.type
      );
      if (posMatch) {
        card.ankiId = posMatch.ankiId;
        usedStateIds.add(posMatch.ankiId);
      }
    }
  }

  // Pass 4: Adopt card ID from another note if the card (exact content hash) moved across notes
  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (!card.ankiId && !card._hadDuplicateAnkiId && card.hash) {
      let adopted = null;
      for (const [otherPath, otherState] of Object.entries(settings.internalCardState)) {
        if (otherPath === notePath || !otherState) continue;
        if (otherNoteHashesByPath && otherNoteHashesByPath.get(otherPath)?.has(card.hash)) {
          continue;
        }
        for (const [entryKey, entry] of Object.entries(otherState)) {
          if (entry && entry.ankiId && !usedStateIds.has(entry.ankiId) && entry.hash === card.hash) {
            adopted = { otherState, entryKey, ankiId: Number(entry.ankiId) };
            break;
          }
        }
        if (adopted) break;
      }
      if (adopted) {
        card.ankiId = adopted.ankiId;
        usedStateIds.add(adopted.ankiId);
        delete adopted.otherState[adopted.entryKey];
      }
    }
  }

  const requiredDecks = new Set(parsed.cards.map((c) => c.deckName));
  for (const dName of requiredDecks) {
    await client.createDeck(dName);
  }

  const existingIdsToQuery = parsed.cards
    .map((c) => c.ankiId)
    .filter((id) => typeof id === "number" && id > 0);

  const infoMap = new Map();
  if (existingIdsToQuery.length > 0) {
    const infos = await client.notesInfo(existingIdsToQuery);
    if (!Array.isArray(infos)) {
      throw new Error("AnkiConnect notesInfo gab keine gültige Antwort zurück.");
    }
    for (const info of infos) {
      if (info && info.noteId) {
        infoMap.set(Number(info.noteId), info);
      }
    }
  }

  const uploadedMediaMap = new Map();
  const commentUpdates = [];
  const activeAnkiIds = new Set(
    parsed.cards
      .map((c) => c.ankiId)
      .filter((id) => typeof id === "number" && id > 0)
  );
  const replacedAnkiIds = new Set();

  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    const previousAnkiId = card.ankiId ? Number(card.ankiId) : null;
    const payload = buildAnkiNotePayload(
      card,
      parsed.noteTags,
      vaultName,
      notePath,
      settings
    );

    // Upload referenced media files if enabled
    if (settings.uploadMedia && resolveMediaBase64 && payload.mediaRefs.length > 0) {
      for (const mediaRef of payload.mediaRefs) {
        if (uploadedMediaMap.has(mediaRef)) {
          const cached = uploadedMediaMap.get(mediaRef);
          replaceStoredMediaName(payload.fields, cached.targetFileName, cached.storedName);
          continue;
        }
        try {
          const mediaData = await resolveMediaBase64(mediaRef, notePath);
          if (mediaData && mediaData.filename && mediaData.base64) {
            const targetFileName = mediaData.filename.toLowerCase();
            const storedName = await client.storeMediaFile(
              targetFileName,
              mediaData.base64
            );
            const effectiveStoredName =
              typeof storedName === "string" && storedName ? storedName : targetFileName;
            replaceStoredMediaName(payload.fields, targetFileName, effectiveStoredName);
            uploadedMediaMap.set(mediaRef, {
              targetFileName,
              storedName: effectiveStoredName
            });
          } else {
            stats.errors.push(`Bild/Medium nicht im Vault gefunden: ${mediaRef}`);
          }
        } catch (err) {
          stats.errors.push(`Media-Upload fehlgeschlagen (${mediaRef}): ${err.message}`);
        }
      }
    }

    const existingInfo = card.ankiId ? infoMap.get(Number(card.ankiId)) : null;
    const prevRecord = prevEntries.find((e) => e.ankiId === card.ankiId);

    try {
      if (
        card.ankiId &&
        existingInfo &&
        existingInfo.modelName === payload.modelName
      ) {
        const fieldsChanged = Object.entries(payload.fields).some(
          ([k, v]) => (existingInfo.fields?.[k]?.value ?? "") !== v
        );
        const deckChanged = !prevRecord || prevRecord.deckName !== payload.deckName;

        const existingTagSet = new Set(
          Array.isArray(existingInfo.tags)
            ? existingInfo.tags.map((t) => String(t).toLowerCase())
            : []
        );
        const missingTags = payload.tags.filter(
          (tag) => tag && !existingTagSet.has(tag.toLowerCase())
        );
        let tagsAdded = false;
        if (missingTags.length > 0) {
          await client.addTags([card.ankiId], missingTags.join(" "));
          tagsAdded = true;
        }

        if (fieldsChanged) {
          await client.updateNoteFields(card.ankiId, payload.fields);
        }

        let targetCards = Array.isArray(existingInfo.cards) ? existingInfo.cards : [];
        if (fieldsChanged && (card.type === "cloze" || card.type === "occlusion")) {
          try {
            const refreshedInfos = await client.notesInfo([card.ankiId]);
            if (
              Array.isArray(refreshedInfos) &&
              refreshedInfos[0] &&
              Array.isArray(refreshedInfos[0].cards)
            ) {
              targetCards = refreshedInfos[0].cards;
            }
          } catch (_) {}
        }

        if (
          (deckChanged || (fieldsChanged && (card.type === "cloze" || card.type === "occlusion"))) &&
          targetCards.length > 0
        ) {
          await client.changeDeck(targetCards, payload.deckName);
        }

        if (
          fieldsChanged ||
          tagsAdded ||
          (prevRecord && prevRecord.deckName !== payload.deckName)
        ) {
          stats.updated++;
        } else {
          stats.unchanged++;
        }

        activeAnkiIds.add(card.ankiId);
        nextNoteState[`card_${idx}_${card.hash}`] = {
          ankiId: card.ankiId,
          deckName: payload.deckName,
          modelName: payload.modelName,
          type: card.type,
          hash: card.hash,
          front: card.front,
          back: card.back,
          cardIndex: idx
        };

        if (settings.idStorageMode === "comment" && card.idCommentLine === null) {
          commentUpdates.push({ card, ankiId: card.ankiId });
        }
      } else {
        const oldAnkiIdToReplace =
          previousAnkiId && existingInfo && existingInfo.modelName !== payload.modelName
            ? previousAnkiId
            : null;

        const newId = await client.addNote({
          deckName: payload.deckName,
          modelName: payload.modelName,
          fields: payload.fields,
          tags: payload.tags
        });

        if (!newId) {
          throw new Error("addNote gab keine gültige ID zurück.");
        }

        const numericId = Number(newId);
        const wasExisting = Boolean(previousAnkiId);

        if (previousAnkiId && previousAnkiId !== numericId) {
          replacedAnkiIds.add(previousAnkiId);
          activeAnkiIds.delete(previousAnkiId);
          if (globalActiveAnkiIds instanceof Set) {
            globalActiveAnkiIds.delete(previousAnkiId);
          }
        }

        if (oldAnkiIdToReplace) {
          try {
            await client.deleteNotes([oldAnkiIdToReplace]);
          } catch (delErr) {
            stats.errors.push(
              `Alte Karte (${oldAnkiIdToReplace}) konnte nicht entfernt werden: ${delErr.message}`
            );
          }
        }

        card.ankiId = numericId;
        activeAnkiIds.add(numericId);
        if (globalActiveAnkiIds instanceof Set) {
          globalActiveAnkiIds.add(numericId);
        }

        if (wasExisting && existingInfo) {
          stats.updated++;
        } else {
          stats.created++;
        }

        nextNoteState[`card_${idx}_${card.hash}`] = {
          ankiId: numericId,
          deckName: payload.deckName,
          modelName: payload.modelName,
          type: card.type,
          hash: card.hash,
          front: card.front,
          back: card.back,
          cardIndex: idx
        };

        if (settings.idStorageMode === "comment") {
          commentUpdates.push({ card, ankiId: numericId });
        }
      }
    } catch (err) {
      if (card.ankiId) {
        activeAnkiIds.add(card.ankiId);
        nextNoteState[`card_${idx}_${card.hash}`] = prevRecord || {
          ankiId: card.ankiId,
          deckName: payload.deckName,
          modelName: payload.modelName,
          type: card.type,
          hash: card.hash,
          front: card.front,
          back: card.back,
          cardIndex: idx
        };
      }
      stats.errors.push(
        `Fehler bei Karte (Zeile ${card.startLine + 1} in ${notePath}): ${err.message}`
      );
    }
  }

  // Protect cards whose <!--anki:ID--> comment still exists in the note (e.g. temporary syntax typo)
  const rawCommentIds = extractCommentIdsFromContent(content);
  for (const prevEntry of prevEntries) {
    if (
      prevEntry.ankiId &&
      !activeAnkiIds.has(prevEntry.ankiId) &&
      !replacedAnkiIds.has(prevEntry.ankiId)
    ) {
      if (rawCommentIds.has(prevEntry.ankiId)) {
        activeAnkiIds.add(prevEntry.ankiId);
        nextNoteState[`preserved_${prevEntry.ankiId}`] = prevEntry;
      } else {
        if (otherNoteHashesByPath && prevEntry.hash) {
          // If this card moved to another note, transfer ownership to that note so ID & history stay intact
          for (const [targetPath, targetHashes] of otherNoteHashesByPath.entries()) {
            if (targetPath === notePath || !(targetHashes instanceof Set) || !targetHashes.has(prevEntry.hash)) {
              continue;
            }
            if (!settings.internalCardState[targetPath]) {
              settings.internalCardState[targetPath] = {};
            }
            const targetState = settings.internalCardState[targetPath];
            const alreadyHasHashId = Object.values(targetState).some(
              (e) => e && e.ankiId && e.hash === prevEntry.hash
            );
            if (!alreadyHasHashId) {
              targetState[`transferred_${prevEntry.ankiId}`] = {
                ...prevEntry,
                cardIndex: -1
              };
              activeAnkiIds.add(prevEntry.ankiId);
              break;
            }
          }
        }
        if (!activeAnkiIds.has(prevEntry.ankiId) && stats.errors.length > 0) {
          activeAnkiIds.add(prevEntry.ankiId);
          nextNoteState[`preserved_${prevEntry.ankiId}`] = prevEntry;
        }
      }
    }
  }

  if (settings.deleteOrphanedCards && stats.errors.length === 0) {
    const otherNotesActiveIds = new Set();
    for (const [otherPath, otherState] of Object.entries(settings.internalCardState)) {
      if (otherPath === notePath || !otherState) continue;
      for (const entry of Object.values(otherState)) {
        if (entry && entry.ankiId) {
          otherNotesActiveIds.add(Number(entry.ankiId));
        }
      }
    }

    const orphanedEntries = [];
    const seenOrphanIds = new Set();
    for (const e of prevEntries) {
      if (
        e.ankiId &&
        !activeAnkiIds.has(e.ankiId) &&
        !replacedAnkiIds.has(e.ankiId) &&
        !otherNotesActiveIds.has(e.ankiId) &&
        !(globalActiveAnkiIds && globalActiveAnkiIds.has(e.ankiId)) &&
        !(globalActiveCardHashes && e.hash && globalActiveCardHashes.has(e.hash))
      ) {
        if (!seenOrphanIds.has(e.ankiId)) {
          seenOrphanIds.add(e.ankiId);
          orphanedEntries.push(e);
        }
      }
    }
    const orphanedIds = orphanedEntries.map((e) => e.ankiId);

    if (orphanedIds.length > 0) {
      try {
        await client.deleteNotes(orphanedIds);
        stats.deleted += orphanedIds.length;
      } catch (err) {
        stats.errors.push(`Fehler beim Löschen entfernter Karten: ${err.message}`);
        for (const entry of orphanedEntries) {
          nextNoteState[`preserved_${entry.ankiId}`] = entry;
        }
      }
    }
  }

  settings.internalCardState[notePath] = nextNoteState;

  if (writeUpdatedNoteContent) {
    if (settings.idStorageMode === "internal" && stats.errors.length === 0) {
      if (ANKI_ID_COMMENT_REGEX.test(content)) {
        const cleanedContent = stripAnkiCommentsFromContent(content);
        if (cleanedContent !== content) {
          await writeUpdatedNoteContent(cleanedContent);
        }
      }
    } else if (
      settings.idStorageMode === "comment" &&
      commentUpdates.length > 0
    ) {
      const updatedContent = applyAnkiIdsToNoteContent(
        content,
        commentUpdates,
        settings
      );
      if (updatedContent !== content) {
        await writeUpdatedNoteContent(updatedContent);
      }
    }
  }

  return stats;
}

module.exports = {
  CARD_CSS,
  getModelDefinitions,
  normalizeHostToAnkiUrl,
  resolveAnkiConnectUrl,
  buildAnkiMobileUrlScheme,
  AnkiConnectClient,
  buildAnkiNotePayload,
  syncNoteWithAnki
};
