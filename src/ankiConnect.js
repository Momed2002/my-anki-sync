/**
 * AnkiConnect Client, Native Image Occlusion & Mobile/Homeserver Synchronization Engine
 */

const {
  parseNote,
  applyAnkiIdsToNoteContent,
  stripAnkiCommentsFromContent,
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
    const existing = new Set(await this.modelNames());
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
    const imageFileName = card.occlusion.imageRef.split("/").pop().toLowerCase();
    mediaRefs = [card.occlusion.imageRef];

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
      .map((t) => String(t || "").trim().replace(/^#/, ""))
      .filter(Boolean)
  );

  if (settings.syncNoteTagsToAnki && Array.isArray(noteTags)) {
    const triggerSet = new Set(
      (settings.flashcardTags || []).map((t) =>
        String(t || "").trim().replace(/^#/, "").toLowerCase()
      )
    );
    for (const rawTag of noteTags) {
      const cleanTag = String(rawTag || "").trim().replace(/^#/, "");
      if (cleanTag && !triggerSet.has(cleanTag.toLowerCase())) {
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
  writeUpdatedNoteContent = null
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

  const usedStateIds = new Set();
  for (const card of parsed.cards) {
    if (card.ankiId) {
      usedStateIds.add(card.ankiId);
    }
  }

  const prevEntries = Object.values(previousNoteState);
  for (const card of parsed.cards) {
    if (!card.ankiId) {
      const hashMatch = prevEntries.find(
        (e) => e.ankiId && !usedStateIds.has(e.ankiId) && e.hash === card.hash
      );
      if (hashMatch) {
        card.ankiId = hashMatch.ankiId;
        usedStateIds.add(hashMatch.ankiId);
      }
    }
  }

  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
    if (!card.ankiId) {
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

  const requiredDecks = new Set(parsed.cards.map((c) => c.deckName));
  for (const dName of requiredDecks) {
    await client.createDeck(dName);
  }

  const existingIdsToQuery = parsed.cards
    .map((c) => c.ankiId)
    .filter((id) => typeof id === "number" && id > 0);

  const infoMap = new Map();
  if (existingIdsToQuery.length > 0) {
    try {
      const infos = await client.notesInfo(existingIdsToQuery);
      if (Array.isArray(infos)) {
        for (const info of infos) {
          if (info && info.noteId) {
            infoMap.set(Number(info.noteId), info);
          }
        }
      }
    } catch (_) {}
  }

  const uploadedMediaMap = new Map();
  const commentUpdates = [];
  const activeAnkiIds = new Set();

  for (let idx = 0; idx < parsed.cards.length; idx++) {
    const card = parsed.cards[idx];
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
          if (cached.storedName && cached.storedName !== cached.targetFileName) {
            for (const key of Object.keys(payload.fields)) {
              payload.fields[key] = payload.fields[key]
                .split(escapeHtml(cached.targetFileName))
                .join(escapeHtml(cached.storedName));
            }
          }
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
            if (
              typeof storedName === "string" &&
              storedName &&
              storedName !== targetFileName
            ) {
              for (const key of Object.keys(payload.fields)) {
                payload.fields[key] = payload.fields[key]
                  .split(escapeHtml(targetFileName))
                  .join(escapeHtml(storedName));
              }
            }
            uploadedMediaMap.set(mediaRef, {
              targetFileName,
              storedName: typeof storedName === "string" && storedName ? storedName : targetFileName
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

        if (fieldsChanged) {
          await client.updateNoteFields(card.ankiId, payload.fields);
        }
        if (
          deckChanged &&
          Array.isArray(existingInfo.cards) &&
          existingInfo.cards.length > 0
        ) {
          await client.changeDeck(existingInfo.cards, payload.deckName);
        }

        if (fieldsChanged || (prevRecord && prevRecord.deckName !== payload.deckName)) {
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
          cardIndex: idx
        };

        if (settings.idStorageMode === "comment" && card.idCommentLine === null) {
          commentUpdates.push({ card, ankiId: card.ankiId });
        }
      } else {
        if (card.ankiId && existingInfo && existingInfo.modelName !== payload.modelName) {
          await client.deleteNotes([card.ankiId]);
        }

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
        const wasExisting = Boolean(card.ankiId);
        card.ankiId = numericId;
        activeAnkiIds.add(numericId);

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
          cardIndex: idx
        };

        if (settings.idStorageMode === "comment") {
          commentUpdates.push({ card, ankiId: numericId });
        }
      }
    } catch (err) {
      stats.errors.push(
        `Fehler bei Karte (Zeile ${card.startLine + 1} in ${notePath}): ${err.message}`
      );
    }
  }

  if (settings.deleteOrphanedCards) {
    const orphanedIds = prevEntries
      .map((e) => e.ankiId)
      .filter((id) => id && !activeAnkiIds.has(id));

    if (orphanedIds.length > 0) {
      try {
        await client.deleteNotes(orphanedIds);
        stats.deleted += orphanedIds.length;
      } catch (err) {
        stats.errors.push(`Fehler beim Löschen entfernter Karten: ${err.message}`);
      }
    }
  }

  settings.internalCardState[notePath] = nextNoteState;

  if (writeUpdatedNoteContent) {
    if (settings.idStorageMode === "internal") {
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
