const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const { DEFAULT_SETTINGS } = require("../src/settings");
const { resolveDeckName, normalizeDeckString, extractDeckFromTag, isPathIgnored, checkNoteEligibility } = require("../src/deckResolver");
const {
  computeBlockLines,
  parseNote,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  processClozeText,
  splitSingleLineBySeparator,
  extractAndStripAnkiComment,
  extractCommentIdsFromContent,
  stripAnkiCommentsFromContent,
  applyAnkiIdsToNoteContent
} = require("../src/parser");
const { SAFE_DATA_IMAGE_URI_REGEX, formatMarkdownForAnki } = require("../src/formatter");
const {
  getModelDefinitions,
  AnkiConnectClient,
  buildAnkiNotePayload,
  normalizeHostToAnkiUrl,
  sanitizeUrlForDisplay,
  resolveAnkiConnectUrl,
  syncNoteWithAnki,
  cleanupDeletedNoteState,
  filterDeferredDeletions,
  previewNoteSyncDiff
} = require("../src/ankiConnect");

function cloneSettings(overrides = {}) {
  return JSON.parse(
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      ...overrides
    })
  );
}

test("Manual Deck Categorization: supports inline `deck: ...`, YAML `deck:`, and `#anki/Deck/Subdeck` tags", () => {
  const settings = cloneSettings({
    deckMode: "manual",
    folderBasedDecks: false
  });

  const inlineNote = `#anki
deck: 3. Semester / Verteilte-Systeme 1

Frage 1 :: Antwort 1
`;
  const parsedInline = parseNote(
    inlineNote,
    "3. Semester/Verteilte-Systeme 1/Flashcards/Systemmodelle.md",
    settings
  );
  assert.equal(parsedInline.deckName, "3. Semester::Verteilte-Systeme 1");
  assert.equal(parsedInline.cards.length, 1);
  assert.equal(parsedInline.cards[0].deckName, "3. Semester::Verteilte-Systeme 1");

  const subtagNote = `#anki/3._Semester/Verteilte-Systeme_1

Frage 2 :: Antwort 2
`;
  const parsedSubtag = parseNote(subtagNote, "Notiz.md", settings);
  assert.equal(parsedSubtag.deckName, "3. Semester::Verteilte-Systeme 1");

  const yamlNote = `---
deck: 2. Semester -> Datenbanksysteme
tags: [anki]
---
Frage 3 :: Antwort 3
`;
  const parsedYaml = parseNote(yamlNote, "Notiz.md", settings);
  assert.equal(parsedYaml.deckName, "2. Semester::Datenbanksysteme");

  // Note with explicit `deck:` directive is eligible even without a #flashcards tag
  const explicitDeckOnlyNote = `deck: 3. Semester / Verteilte-Systeme 1

Frage ohne Tag :: Antwort ohne Tag
`;
  const parsedExplicitOnly = parseNote(explicitDeckOnlyNote, "NotizOhneTag.md", settings);
  assert.equal(parsedExplicitOnly.eligible, true);
  assert.equal(parsedExplicitOnly.cards.length, 1);
});

test("Image Occlusion: serializes, parses, and builds native Anki Image Occlusion payload", () => {
  const settings = cloneSettings();

  const serialized = serializeOcclusionBlock({
    imageRef: "Pasted image 20261111235852.png",
    header: "Architektur-Komponenten",
    extra: "Kapitel 2",
    mode: "hide-all",
    rects: [
      { shape: "rect", clozeNum: 1, left: 0.12, top: 0.25, width: 0.3, height: 0.15 },
      { shape: "ellipse", clozeNum: 1, left: 0.45, top: 0.25, width: 0.2, height: 0.15 },
      { shape: "rect", clozeNum: 2, left: 0.55, top: 0.6, width: 0.25, height: 0.12 }
    ]
  });

  const noteContent = `#anki
deck: Verteilte-Systeme 1 / Systemmodelle und Architekturen

${serialized}
`;

  const parsed = parseNote(noteContent, "Systemmodelle.md", settings);
  assert.equal(parsed.cards.length, 1);
  const card = parsed.cards[0];
  assert.equal(card.type, "occlusion");
  assert.equal(card.occlusion.imageRef, "Pasted image 20261111235852.png");
  assert.equal(card.occlusion.rects.length, 3);
  assert.match(
    card.occlusion.ankiOcclusionText,
    /\{\{c1::image-occlusion:rect:left=0\.12:top=0\.25:width=0\.3:height=0\.15:oi=1\}\}/
  );
  assert.match(
    card.occlusion.ankiOcclusionText,
    /\{\{c1::image-occlusion:ellipse:left=0\.45:top=0\.25:width=0\.2:height=0\.15:oi=1\}\}/
  );

  const payload = buildAnkiNotePayload(
    card,
    parsed.noteTags,
    "FH-Vault",
    "Systemmodelle.md",
    settings
  );

  assert.equal(payload.modelName, "My-Anki Image Occlusion");
  assert.equal(payload.fields.Image, '<img src="pasted image 20261111235852.png">');
  assert.equal(payload.fields.Header, "Architektur-Komponenten");
  assert.equal(payload.fields["Back Extra"], "Kapitel 2");
  assert.deepEqual(payload.mediaRefs, ["Pasted image 20261111235852.png"]);
});

test("AnkiConnect URL Resolution: normalizes localhost, LAN IP, custom port, and HTTPS", () => {
  const defaultSettings = cloneSettings();
  assert.equal(resolveAnkiConnectUrl(defaultSettings), "http://127.0.0.1:8765");

  const customIpSettings = cloneSettings({ ankiConnectUrl: "192.168.178.50" });
  assert.equal(resolveAnkiConnectUrl(customIpSettings), "http://192.168.178.50:8765");

  const customPortSettings = cloneSettings({ ankiConnectUrl: "10.0.0.42:9999" });
  assert.equal(resolveAnkiConnectUrl(customPortSettings), "http://10.0.0.42:9999");

  const httpsSettings = cloneSettings({ ankiConnectUrl: "https://anki.example.com/" });
  assert.equal(resolveAnkiConnectUrl(httpsSettings), "https://anki.example.com");
});

test("Inline Comment Checking: only checks the first line immediately after a card and ignores <!--SR:...--> comments", () => {
  const settings = cloneSettings();
  const content = `#anki
deck: 3. Semester / Verteilte-Systeme 1

Frage 1 ::: Antwort 1
<!--SR:!fsrs,2026-11-11T23:00:04.586Z,0,1.2931,5.11217071,1,1,0,0,2026-11-11T22:54:04.586Z!2000-01-01,1,250-->
<!--anki:1794437661084-->

Mehrzeilige Karte
?
Antwort hier
<!--anki:1794437661032-->
<!--SR:!2026-11-12,4,250-->

Lückentext mit ==Lücke== und <!--SR:!2026-11-12,4,250-->
<!--anki:1794437661099-->
`;

  const parsed = parseNote(content, "Test.md", settings);
  assert.equal(parsed.cards.length, 3);
  // <!--anki:...--> is on the 2nd line after card 1, so it must NOT be attached
  assert.equal(parsed.cards[0].ankiId, null);
  assert.equal(parsed.cards[0].idCommentLine, null);
  // <!--anki:...--> is on the 1st line immediately after card 2, so it IS attached
  assert.equal(parsed.cards[1].ankiId, 1794437661032);
  assert.equal(parsed.cards[1].idCommentLine, 10);
  // <!--SR:...--> is NOT stripped from card text anymore, and 1st line <!--anki:...--> IS attached
  assert.match(parsed.cards[2].front, /<!--SR:!2026-11-12,4,250-->/);
  assert.equal(parsed.cards[2].ankiId, 1794437661099);
});

test("Formatter: lowercases image filenames for Linux Anki media compatibility", () => {
  const md = `Hier ist $E = mc^2$ und ein Bild: ![[Pasted image 20261111235852.png|400]]
~~~ sql
SELECT * FROM users WHERE age > 18;
~~~
- Punkt 1
- Punkt 2`;

  const res = formatMarkdownForAnki(md);
  assert.deepEqual(res.mediaRefs, ["Pasted image 20261111235852.png"]);
  assert.match(res.html, /<img src="pasted image 20261111235852\.png" width="400">/);
  assert.match(res.html, /<ul><li>Punkt 1<\/li><li>Punkt 2<\/li><\/ul>/);
});

test("Parser Resilience: unclosed code fences, unclosed math blocks, unclosed YAML, unmatched backticks, and LaTeX braces in clozes", () => {
  const settings = cloneSettings();

  const unclosedFenceNote = `---
#anki
deck: Uni / Informatik

\`\`\`python
print("forgot to close fence")

Frage nach offenem Codeblock :: Antwort bleibt erhalten

$$
x^2 + y^2 = z^2

Frage nach offenem Mathblock :: Antwort 2 bleibt erhalten

Was ist \` (Backtick) :: Ein Zeichen

Potenz: {{$2^{10}$}} und Bruch: {{\\frac{1}{2}}}
`;

  const parsed = parseNote(unclosedFenceNote, "Resilienz.md", settings);
  assert.equal(parsed.eligible, true);
  assert.equal(parsed.deckName, "Uni::Informatik");
  assert.equal(parsed.cards.length, 4);
  assert.equal(parsed.cards[0].front, "Frage nach offenem Codeblock");
  assert.equal(parsed.cards[1].front, "Frage nach offenem Mathblock");
  assert.equal(parsed.cards[2].front, "Was ist ` (Backtick)");
  assert.equal(parsed.cards[2].back, "Ein Zeichen");
  assert.match(parsed.cards[3].front, /\{\{c1::\$2\^\{10\}\$\}\}/);
  assert.match(parsed.cards[3].front, /\{\{c2::\\frac\{1\}\{2\}\}\}/);
});

function createMockClient(initialNotes = {}, overrides = {}) {
  let nextId = 9000;
  const notes = new Map();
  for (const [idStr, note] of Object.entries(initialNotes)) {
    notes.set(Number(idStr), JSON.parse(JSON.stringify(note)));
  }
  const calls = [];

  const client = {
    calls,
    notes,
    async createDeck(deck) {
      calls.push({ action: "createDeck", deck });
      return 1;
    },
    async notesInfo(ids) {
      calls.push({ action: "notesInfo", ids });
      if (overrides.notesInfo) return overrides.notesInfo(ids);
      return ids.map((id) => notes.get(Number(id)) || {});
    },
    async addNote(note) {
      calls.push({ action: "addNote", note });
      if (overrides.addNote) return overrides.addNote(note);
      const id = nextId++;
      notes.set(id, {
        noteId: id,
        modelName: note.modelName,
        tags: note.tags || [],
        cards: [id * 10],
        fields: Object.fromEntries(
          Object.entries(note.fields).map(([k, v]) => [k, { value: v }])
        )
      });
      return id;
    },
    async updateNoteFields(id, fields) {
      calls.push({ action: "updateNoteFields", id, fields });
      if (overrides.updateNoteFields) return overrides.updateNoteFields(id, fields);
      const existing = notes.get(Number(id));
      if (existing) {
        for (const [k, v] of Object.entries(fields)) {
          existing.fields[k] = { value: v };
        }
      }
      return null;
    },
    async deleteNotes(ids) {
      calls.push({ action: "deleteNotes", ids });
      if (overrides.deleteNotes) return overrides.deleteNotes(ids);
      for (const id of ids) {
        notes.delete(Number(id));
      }
      return null;
    },
    async addTags(ids, tags) {
      calls.push({ action: "addTags", ids, tags });
      if (overrides.addTags) return overrides.addTags(ids, tags);
      return null;
    },
    async changeDeck(cards, deck) {
      calls.push({ action: "changeDeck", cards, deck });
      if (overrides.changeDeck) return overrides.changeDeck(cards, deck);
      return null;
    },
    async storeMediaFile(filename, data) {
      calls.push({ action: "storeMediaFile", filename });
      return filename;
    }
  };

  return client;
}

test("Sync Safety: failed notesInfo or failed updateNoteFields never deletes existing cards", async () => {
  const settings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settings.internalCardState["Note.md"] = {
    card_0: {
      ankiId: 1001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "h1",
      front: "F1",
      back: "A1",
      cardIndex: 0
    }
  };

  const content = `#anki\nF1 :: A1 neu\n<!--anki:1001-->\n`;

  const failingInfoClient = createMockClient(
    {},
    {
      notesInfo: async () => {
        throw new Error("AnkiConnect timeout");
      }
    }
  );
  await assert.rejects(
    () =>
      syncNoteWithAnki({
        notePath: "Note.md",
        content,
        vaultName: "Vault",
        settings,
        client: failingInfoClient
      }),
    /AnkiConnect timeout/
  );
  assert.equal(
    failingInfoClient.calls.some((c) => c.action === "deleteNotes" || c.action === "addNote"),
    false
  );

  const failingUpdateClient = createMockClient(
    {
      1001: {
        noteId: 1001,
        modelName: "My-Anki Basic",
        tags: ["obsidian"],
        cards: [10010],
        fields: { Front: { value: "F1" }, Back: { value: "A1" }, Context: { value: "" }, Source: { value: "" } }
      }
    },
    {
      updateNoteFields: async () => {
        throw new Error("Update failed");
      }
    }
  );
  const stats = await syncNoteWithAnki({
    notePath: "Note.md",
    content,
    vaultName: "Vault",
    settings,
    client: failingUpdateClient
  });
  assert.equal(stats.errors.length, 1);
  assert.equal(failingUpdateClient.calls.some((c) => c.action === "deleteNotes"), false);
  assert.equal(Object.values(settings.internalCardState["Note.md"])[0].ankiId, 1001);
});

test("Sync Safety: card with temporary syntax typo whose <!--anki:ID--> comment remains is NOT deleted", async () => {
  const settings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settings.internalCardState["Note.md"] = {
    card_0: {
      ankiId: 2001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "h1",
      front: "Frage",
      back: "Antwort",
      cardIndex: 0
    }
  };

  // User accidentally wrote `:` instead of `::`, so parser sees 0 cards,
  // but `<!--anki:2001-->` is still present in the note.
  const typoContent = `#anki\nFrage : Antwort\n<!--anki:2001-->\n`;
  const client = createMockClient({
    2001: {
      noteId: 2001,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [20010],
      fields: { Front: { value: "Frage" }, Back: { value: "Antwort" }, Context: { value: "" }, Source: { value: "" } }
    }
  });

  const stats = await syncNoteWithAnki({
    notePath: "Note.md",
    content: typoContent,
    vaultName: "Vault",
    settings,
    client
  });

  assert.equal(stats.deleted, 0);
  assert.equal(client.calls.some((c) => c.action === "deleteNotes"), false);
  assert.equal(client.notes.has(2001), true);
  assert.equal(Object.values(settings.internalCardState["Note.md"])[0].ankiId, 2001);
});

test("Sync Safety: copy-pasting a card with duplicate <!--anki:ID--> keeps original ID and creates new ID for copy", async () => {
  const settings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settings.internalCardState["Note.md"] = {
    card_0: {
      ankiId: 3001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "other",
      front: "Original",
      back: "Antwort 1",
      cardIndex: 0
    }
  };

  const content = `#anki
Original :: Antwort 1
<!--anki:3001-->

Kopie :: Antwort 2
<!--anki:3001-->
`;

  const client = createMockClient({
    3001: {
      noteId: 3001,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [30010],
      fields: { Front: { value: "Original" }, Back: { value: "Antwort 1" }, Context: { value: "" }, Source: { value: "" } }
    }
  });

  let writtenContent = content;
  const stats = await syncNoteWithAnki({
    notePath: "Note.md",
    content,
    vaultName: "Vault",
    settings,
    client,
    writeUpdatedNoteContent: async (newContent) => {
      writtenContent = newContent;
    }
  });

  assert.equal(stats.created, 1);
  assert.equal(stats.deleted, 0);
  assert.match(writtenContent, /Original :: Antwort 1\n<!--anki:3001-->/);
  assert.match(writtenContent, /Kopie :: Antwort 2\n<!--anki:9000-->/);
});

test("Sync Safety: inserting a card at top AND editing an existing card's answer in internal mode updates instead of deleting", async () => {
  const settings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });

  const initialContent = `#anki
Bestehende Frage :: Alte Antwort
`;
  const client = createMockClient();

  await syncNoteWithAnki({
    notePath: "Note.md",
    content: initialContent,
    vaultName: "Vault",
    settings,
    client
  });

  const existingId = Object.values(settings.internalCardState["Note.md"])[0].ankiId;
  assert.equal(existingId, 9000);

  const editedContent = `#anki
Neue Frage oben :: Neue Antwort oben

Bestehende Frage :: Bearbeitete Antwort
`;

  const stats = await syncNoteWithAnki({
    notePath: "Note.md",
    content: editedContent,
    vaultName: "Vault",
    settings,
    client
  });

  assert.equal(stats.created, 1);
  assert.equal(stats.updated, 1);
  assert.equal(stats.deleted, 0);
  assert.equal(client.calls.some((c) => c.action === "deleteNotes"), false);
  assert.equal(client.notes.get(9000).fields.Back.value, "Bearbeitete Antwort");
});

test("Sync Safety: changing card type creates the new note BEFORE deleting the old note (no loss if addNote fails)", async () => {
  const settings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  const content = `#anki
Frage ::: Antwort
<!--anki:4001-->
`;

  // 1. If addNote fails, old note 4001 MUST NOT be deleted
  const failAddClient = createMockClient(
    {
      4001: {
        noteId: 4001,
        modelName: "My-Anki Basic",
        tags: ["obsidian"],
        cards: [40010],
        fields: { Front: { value: "Frage" }, Back: { value: "Antwort" }, Context: { value: "" }, Source: { value: "" } }
      }
    },
    {
      addNote: async () => {
        throw new Error("addNote failed");
      }
    }
  );
  const failStats = await syncNoteWithAnki({
    notePath: "Note.md",
    content,
    vaultName: "Vault",
    settings,
    client: failAddClient
  });
  assert.equal(failStats.errors.length, 1);
  assert.equal(failAddClient.notes.has(4001), true);
  assert.equal(failAddClient.calls.some((c) => c.action === "deleteNotes"), false);

  // 2. When addNote succeeds, addNote is called BEFORE deleteNotes
  const okClient = createMockClient({
    4001: {
      noteId: 4001,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [40010],
      fields: { Front: { value: "Frage" }, Back: { value: "Antwort" }, Context: { value: "" }, Source: { value: "" } }
    }
  });
  const okStats = await syncNoteWithAnki({
    notePath: "Note.md",
    content,
    vaultName: "Vault",
    settings,
    client: okClient
  });
  assert.equal(okStats.updated, 1);
  const addIdx = okClient.calls.findIndex((c) => c.action === "addNote");
  const delIdx = okClient.calls.findIndex((c) => c.action === "deleteNotes");
  assert.ok(addIdx >= 0 && delIdx > addIdx);
  assert.equal(okClient.notes.has(4001), false);
});

test("Sync Safety: moving a card between notes does not delete it when globalActiveAnkiIds is provided", async () => {
  const settings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settings.internalCardState["NoteA.md"] = {
    card_0: {
      ankiId: 5001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "h5001",
      front: "Verschobene Frage",
      back: "Antwort",
      cardIndex: 0
    }
  };

  const client = createMockClient({
    5001: {
      noteId: 5001,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [50010],
      fields: {
        Front: { value: "Verschobene Frage" },
        Back: { value: "Antwort" },
        Context: { value: "" },
        Source: { value: "" }
      }
    }
  });

  // NoteA no longer has the card, but NoteB contains <!--anki:5001-->
  const stats = await syncNoteWithAnki({
    notePath: "NoteA.md",
    content: "#anki\nKeine Karten mehr hier\n",
    vaultName: "Vault",
    settings,
    client,
    globalActiveAnkiIds: new Set([5001])
  });

  assert.equal(stats.deleted, 0);
  assert.equal(client.notes.has(5001), true);
  assert.equal(client.calls.some((c) => c.action === "deleteNotes"), false);
});

test("Formatter & DeckResolver Resilience: safe URI decoding, multi-line cloze with colons, comment stripping in deck", () => {
  const settings = cloneSettings();

  assert.equal(
    normalizeDeckString('"Uni" / "Verteilte Systeme" <!-- kommentar -->'),
    "Uni::Verteilte Systeme"
  );

  const fmt = formatMarkdownForAnki(
    "![Bild](100%_chart.png) und {{c1::Zeile 1\nstd::vector\nZeile 3}} sowie ``a ` b``"
  );
  assert.deepEqual(fmt.mediaRefs, ["100%_chart.png"]);
  assert.match(fmt.html, /<img src="100%_chart\.png" alt="Bild">/);
  assert.match(fmt.html, /\{\{c1::Zeile 1<br>std::vector<br>Zeile 3\}\}/);
  assert.match(fmt.html, /<code class="my-anki-inline-code">a ` b<\/code>/);

  const multiTagNote = `#anki
Zeile 1
#anki Zeile 2
?
Antwort`;
  const parsed = parseNote(multiTagNote, "Newline.md", settings);
  assert.equal(parsed.cards.length, 1);
  assert.match(parsed.cards[0].front, /Zeile 1\n\s*Zeile 2/);
});

test("Sync Safety: replaced Anki IDs are never resurrected or double-deleted", async () => {
  // 1. Model change (Basic -> Reversed) when prevEntries already tracks old ID 6001
  const settingsModelChange = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settingsModelChange.internalCardState["Note.md"] = {
    card_0: {
      ankiId: 6001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "h6001",
      front: "Frage",
      back: "Antwort",
      cardIndex: 0
    }
  };
  const contentModelChange = `#anki\nFrage ::: Antwort\n<!--anki:6001-->\n`;
  const clientModelChange = createMockClient({
    6001: {
      noteId: 6001,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [60010],
      fields: { Front: { value: "Frage" }, Back: { value: "Antwort" }, Context: { value: "" }, Source: { value: "" } }
    }
  });

  let writtenModelChange = "";
  const stats1 = await syncNoteWithAnki({
    notePath: "Note.md",
    content: contentModelChange,
    vaultName: "Vault",
    settings: settingsModelChange,
    client: clientModelChange,
    writeUpdatedNoteContent: async (newContent) => {
      writtenModelChange = newContent;
    }
  });

  assert.equal(stats1.updated, 1);
  assert.equal(stats1.deleted, 0);
  const delCalls1 = clientModelChange.calls.filter((c) => c.action === "deleteNotes");
  assert.equal(delCalls1.length, 1);
  assert.deepEqual(delCalls1[0].ids, [6001]);
  assert.equal(Object.keys(settingsModelChange.internalCardState["Note.md"]).length, 1);
  assert.equal(Object.values(settingsModelChange.internalCardState["Note.md"])[0].ankiId, 9000);
  assert.equal(writtenModelChange, "#anki\nFrage ::: Antwort\n<!--anki:9000-->\n");

  // 2. Card deleted manually in Anki (!existingInfo) gets recreated without deleteNotes or preserved_OLD_ID
  const settingsMissing = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  settingsMissing.internalCardState["Note.md"] = {
    card_0: {
      ankiId: 7001,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: "h7001",
      front: "Frage",
      back: "Antwort",
      cardIndex: 0
    }
  };
  const contentMissing = `#anki\nFrage :: Antwort <!--anki:7001-->\n`;
  const clientMissing = createMockClient({}); // 7001 does not exist in Anki

  let writtenMissing = "";
  const stats2 = await syncNoteWithAnki({
    notePath: "Note.md",
    content: contentMissing,
    vaultName: "Vault",
    settings: settingsMissing,
    client: clientMissing,
    writeUpdatedNoteContent: async (newContent) => {
      writtenMissing = newContent;
    }
  });

  assert.equal(stats2.created, 1);
  assert.equal(stats2.deleted, 0);
  assert.equal(clientMissing.calls.some((c) => c.action === "deleteNotes"), false);
  assert.equal(Object.keys(settingsMissing.internalCardState["Note.md"]).length, 1);
  assert.equal(Object.values(settingsMissing.internalCardState["Note.md"])[0].ankiId, 9000);
  // Same-line comment is updated in place without duplicating on next line
  assert.equal(writtenMissing, "#anki\nFrage :: Antwort <!--anki:9000-->\n");
});

test("Parser & Media Safety: invalid empty single-line card skips comment consumption and renamed audio avoids double prefix", async () => {
  const settings = cloneSettings({ idStorageMode: "comment" });
  const content = `#anki
Unvollständig :: <!--anki:8001-->
<!--anki:8002-->
`;
  const parsed = parseNote(content, "EmptyBack.md", settings);
  assert.equal(parsed.cards.length, 0);

  // Media rename ([sound:tone.mp3] -> [sound:_tone.mp3]) must not become [sound:__tone.mp3]
  const soundClient = {
    async createDeck() { return 1; },
    async notesInfo() { return []; },
    async addNote(note) {
      soundClient.lastAdded = note;
      return 9100;
    },
    async storeMediaFile() {
      return "_tone.mp3";
    }
  };

  const soundContent = `#anki\nHörprobe :: ![[tone.mp3]]\n`;
  await syncNoteWithAnki({
    notePath: "Audio.md",
    content: soundContent,
    vaultName: "Vault",
    settings: cloneSettings({ idStorageMode: "internal" }),
    client: soundClient,
    resolveMediaBase64: async () => ({ filename: "tone.mp3", base64: "AAAA" })
  });

  assert.equal(soundClient.lastAdded.fields.Back, "[sound:_tone.mp3]");
});

test("Cross-Note Card Move in Internal Mode: preserves Anki ID & prevents deletion in either sync order", async () => {
  const { computeCardHash } = require("../src/parser");
  const movedHash = computeCardHash("basic", "Was ist TCP?", "Transportprotokoll");

  // Order A: Source note (NoteA) syncs first after card moved out to NoteB
  const settingsOrderA = cloneSettings({
    idStorageMode: "internal",
    deleteOrphanedCards: true
  });
  settingsOrderA.internalCardState["NoteA.md"] = {
    card_0: {
      ankiId: 6100,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: movedHash,
      front: "Was ist TCP?",
      back: "Transportprotokoll",
      cardIndex: 0
    }
  };

  const callsA = [];
  const clientA = {
    async createDeck() { return 1; },
    async notesInfo(ids) {
      callsA.push({ action: "notesInfo", ids });
      return ids.includes(6100)
        ? [{ noteId: 6100, modelName: "My-Anki Basic", fields: { Front: { value: "old" }, Back: { value: "old" } }, tags: ["obsidian-sync"], cards: [101] }]
        : [];
    },
    async updateNoteFields(note) {
      callsA.push({ action: "updateNoteFields", note });
      return null;
    },
    async addTags() { return null; },
    async changeDeck() { return null; },
    async addNote(note) {
      callsA.push({ action: "addNote", note });
      return 9999;
    },
    async deleteNotes(ids) {
      callsA.push({ action: "deleteNotes", ids });
      return null;
    },
    async storeMediaFile() { return "x"; }
  };

  const otherHashesForA = new Map([["NoteB.md", new Set([movedHash])]]);
  const statsA = await syncNoteWithAnki({
    notePath: "NoteA.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: settingsOrderA,
    client: clientA,
    globalActiveCardHashes: new Set([movedHash]),
    otherNoteHashesByPath: otherHashesForA
  });
  assert.deepEqual(statsA.errors, []);
  assert.equal(statsA.deleted, 0);
  assert.equal(callsA.some((c) => c.action === "deleteNotes"), false);

  const statsB = await syncNoteWithAnki({
    notePath: "NoteB.md",
    content: "#anki\nWas ist TCP? :: Transportprotokoll\n",
    vaultName: "Vault",
    settings: settingsOrderA,
    client: clientA,
    globalActiveCardHashes: new Set(),
    otherNoteHashesByPath: new Map([["NoteA.md", new Set()]])
  });
  assert.deepEqual(statsB.errors, []);
  assert.equal(statsB.created, 0);
  assert.equal(statsB.updated, 1);
  assert.equal(callsA.some((c) => c.action === "addNote"), false);
  assert.equal(Object.values(settingsOrderA.internalCardState["NoteB.md"])[0].ankiId, 6100);

  // Order B: Destination note (NoteB) syncs first before NoteA syncs
  const settingsOrderB = cloneSettings({
    idStorageMode: "internal",
    deleteOrphanedCards: true
  });
  settingsOrderB.internalCardState["NoteA.md"] = {
    card_0: {
      ankiId: 6200,
      deckName: "Default",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: movedHash,
      front: "Was ist TCP?",
      back: "Transportprotokoll",
      cardIndex: 0
    }
  };
  const callsB = [];
  const clientB = {
    async createDeck() { return 1; },
    async notesInfo(ids) {
      callsB.push({ action: "notesInfo", ids });
      return ids.includes(6200)
        ? [{ noteId: 6200, modelName: "My-Anki Basic", fields: { Front: { value: "old" }, Back: { value: "old" } }, tags: ["obsidian-sync"], cards: [102] }]
        : [];
    },
    async updateNoteFields(note) {
      callsB.push({ action: "updateNoteFields", note });
      return null;
    },
    async addTags() { return null; },
    async changeDeck() { return null; },
    async addNote(note) {
      callsB.push({ action: "addNote", note });
      return 9998;
    },
    async deleteNotes(ids) {
      callsB.push({ action: "deleteNotes", ids });
      return null;
    },
    async storeMediaFile() { return "x"; }
  };

  const statsBFirst = await syncNoteWithAnki({
    notePath: "NoteB.md",
    content: "#anki\nWas ist TCP? :: Transportprotokoll\n",
    vaultName: "Vault",
    settings: settingsOrderB,
    client: clientB,
    globalActiveCardHashes: new Set(),
    otherNoteHashesByPath: new Map([["NoteA.md", new Set()]])
  });
  assert.deepEqual(statsBFirst.errors, []);
  assert.equal(statsBFirst.created, 0);
  assert.equal(statsBFirst.updated, 1);
  assert.equal(callsB.some((c) => c.action === "addNote"), false);

  const statsAThen = await syncNoteWithAnki({
    notePath: "NoteA.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: settingsOrderB,
    client: clientB,
    globalActiveCardHashes: new Set([movedHash]),
    otherNoteHashesByPath: new Map([["NoteB.md", new Set([movedHash])]])
  });
  assert.deepEqual(statsAThen.errors, []);
  assert.equal(statsAThen.deleted, 0);
  assert.equal(callsB.some((c) => c.action === "deleteNotes"), false);
});

test("Parser & Formatting Hardening: adjacent multi-line/single-line cards, multi-backtick spans, fenced comment stripping, tag filtering", async () => {
  const settings = cloneSettings();

  // 1. Multi-line card followed immediately by a single-line card without blank line
  const adjacentContent = `#anki
Frage 1
?
Antwort 1
Frage 2 :: Antwort 2

Frage 3
?
Antwort 3
Frage 4
?
Antwort 4
`;
  const parsedAdjacent = parseNote(adjacentContent, "Adjacent.md", settings);
  assert.equal(parsedAdjacent.cards.length, 4);
  assert.equal(parsedAdjacent.cards[0].front, "Frage 1");
  assert.equal(parsedAdjacent.cards[0].back, "Antwort 1");
  assert.equal(parsedAdjacent.cards[1].front, "Frage 2");
  assert.equal(parsedAdjacent.cards[1].back, "Antwort 2");
  assert.equal(parsedAdjacent.cards[2].front, "Frage 3");
  assert.equal(parsedAdjacent.cards[2].back, "Antwort 3");
  assert.equal(parsedAdjacent.cards[3].front, "Frage 4");
  assert.equal(parsedAdjacent.cards[3].back, "Antwort 4");

  // 2. Multi-backtick inline code protects #no-anki and ==cloze==
  const codeProtectedContent = `#anki
Erkläre \`\`Code mit #no-anki und ==keine-Luecke==\`\` :: Hier ist die ==echte Luecke==
`;
  const parsedCode = parseNote(codeProtectedContent, "CodeProtect.md", settings);
  assert.equal(parsedCode.eligible, true);
  assert.equal(parsedCode.cards.length, 1);
  const clozeOut = processClozeText("Nutze ``Syntax ==a==`` und ==Luecke==", settings);
  assert.equal(clozeOut.hasCloze, true);
  assert.match(clozeOut.convertedText, /\{\{c1::Luecke\}\}/);
  assert.ok(clozeOut.convertedText.includes("``Syntax ==a==``"));

  // 3. stripAnkiCommentsFromContent preserves code-block examples while removing real card IDs
  const withCodeBlock = `#anki
Frage :: Antwort
<!--anki:11111-->
\`\`\`markdown
Beispiel :: Text
<!--anki:99999-->
\`\`\`
`;
  const stripped = stripAnkiCommentsFromContent(withCodeBlock);
  assert.equal(stripped.includes("11111"), false);
  assert.equal(stripped.includes("<!--anki:99999-->"), true);

  // 4. buildAnkiNotePayload excludes deck/kategorie/trigger subtags from Anki tags
  const payload = buildAnkiNotePayload(
    {
      type: "basic",
      front: "Q",
      back: "A",
      context: "",
      deckName: "Biologie::Genetik",
      startLine: 0
    },
    ["#anki", "#anki/Sub", "#deck/Biologie", "#kategorie/Bio", "#prüfungsrelevant", "klausur/teil1"],
    "Vault",
    "Note.md",
    cloneSettings({ syncNoteTagsToAnki: true })
  );
  assert.deepEqual(payload.tags, ["obsidian", "prüfungsrelevant", "klausur::teil1"]);

  // 5. Internal mode must not strip <!--anki:ID--> comments when a card failed to sync
  let wroteOnError = false;
  const failingClient = {
    async createDeck() { return 1; },
    async notesInfo() { return []; },
    async addNote() { throw new Error("Simulated Anki error"); }
  };
  const errStats = await syncNoteWithAnki({
    notePath: "ErrNote.md",
    content: "#anki\nFrage :: Antwort\n<!--anki:55555-->\n",
    vaultName: "Vault",
    settings: cloneSettings({ idStorageMode: "internal" }),
    client: failingClient,
    writeUpdatedNoteContent: async () => {
      wroteOnError = true;
    }
  });
  assert.equal(errStats.errors.length, 1);
  assert.equal(wroteOnError, false);
});

test("Deep Audit Protections: non-media embeds, cross-note comment copy vs move, code-protected comment IDs, and deleteNotes retry", async () => {
  const settings = cloneSettings();

  // 1. Non-media wiki embeds (![[#Heading]], ![[OtherNote]]) must not become broken <img src=""> or mediaRefs,
  // and markdown audio ![](clip.mp3) must become [sound:clip.mp3]
  const embedRes = formatMarkdownForAnki(
    "Siehe ![[#Abschnitt 1]] und ![[Basisnotiz]] sowie ![Audio](media/clip.mp3)"
  );
  assert.deepEqual(embedRes.mediaRefs, ["media/clip.mp3"]);
  assert.equal(embedRes.html.includes("<img"), false);
  assert.equal(embedRes.html.includes("[sound:clip.mp3]"), true);
  assert.equal(embedRes.html.includes("Abschnitt 1"), true);
  assert.equal(embedRes.html.includes("Basisnotiz"), true);

  // 2. Cross-note copy-pasted <!--anki:ID--> vs moved <!--anki:ID-->
  const dupCopySettings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  const copyCalls = [];
  let copyWritten = "";
  const copyClient = {
    async createDeck() { return 1; },
    async notesInfo(ids) {
      copyCalls.push({ action: "notesInfo", ids });
      return [{ noteId: 777, modelName: "My-Anki Basic", fields: { Front: { value: "Q" }, Back: { value: "A" } }, tags: ["obsidian"], cards: [1] }];
    },
    async updateNoteFields(id, fields) {
      copyCalls.push({ action: "updateNoteFields", id, fields });
      return null;
    },
    async addNote(note) {
      copyCalls.push({ action: "addNote", note });
      return 888;
    },
    async deleteNotes() { return null; },
    async addTags() { return null; },
    async changeDeck() { return null; }
  };

  // Case 2a: Original note STILL holds <!--anki:777--> (in globalActiveAnkiIds) -> copy gets fresh ID 888
  const copyStats = await syncNoteWithAnki({
    notePath: "NoteCopy.md",
    content: "#anki\nQ :: A\n<!--anki:777-->\n",
    vaultName: "Vault",
    settings: dupCopySettings,
    client: copyClient,
    globalActiveAnkiIds: new Set([777]),
    writeUpdatedNoteContent: async (newContent) => {
      copyWritten = newContent;
    }
  });
  assert.deepEqual(copyStats.errors, []);
  assert.equal(copyStats.created, 1);
  assert.equal(copyCalls.some((c) => c.action === "addNote"), true);
  assert.equal(copyWritten.includes("<!--anki:888-->"), true);

  // Case 2b: Moved <!--anki:777--> (no longer in globalActiveAnkiIds) keeps 777 & removes stale state from old note
  const moveCommentSettings = cloneSettings({ idStorageMode: "comment", deleteOrphanedCards: true });
  moveCommentSettings.internalCardState["OldNote.md"] = {
    card_0: { ankiId: 777, hash: "oldhash", cardIndex: 0, type: "basic", deckName: "Standard" }
  };
  const moveStats = await syncNoteWithAnki({
    notePath: "NewNote.md",
    content: "#anki\nQ :: Updated A\n<!--anki:777-->\n",
    vaultName: "Vault",
    settings: moveCommentSettings,
    client: copyClient,
    globalActiveAnkiIds: new Set()
  });
  assert.deepEqual(moveStats.errors, []);
  assert.equal(moveStats.updated, 1);
  assert.deepEqual(moveCommentSettings.internalCardState["OldNote.md"], {});
  assert.equal(Object.values(moveCommentSettings.internalCardState["NewNote.md"])[0].ankiId, 777);

  // 3. Code-protected <!--anki:99999--> inside inline code or fenced blocks is neither stripped nor treated as Anki ID
  const extractedCodeOnly = extractAndStripAnkiComment("Beispiel: `<!--anki:99999-->`");
  assert.equal(extractedCodeOnly.ankiId, null);
  assert.equal(extractedCodeOnly.cleanText, "Beispiel: `<!--anki:99999-->`");

  const codeCommentNote = `#anki
Frage :: Antwort \`<!--anki:99999-->\`
\`\`\`markdown
<!--anki:88888-->
\`\`\`
`;
  const parsedCodeComment = parseNote(codeCommentNote, "CodeComments.md", settings);
  assert.equal(parsedCodeComment.cards.length, 1);
  assert.equal(parsedCodeComment.cards[0].ankiId, null);
  assert.equal(extractCommentIdsFromContent(codeCommentNote).size, 0);

  // 4. Failed deleteNotes keeps orphaned entry in internalCardState so next sync retries deletion
  const retrySettings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  retrySettings.internalCardState["Retry.md"] = {
    card_0: { ankiId: 4321, hash: "gone", cardIndex: 0, type: "basic", deckName: "Standard" }
  };
  let failDeleteOnce = true;
  const retryClient = {
    async createDeck() { return 1; },
    async notesInfo() { return []; },
    async deleteNotes() {
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new Error("Transient delete error");
      }
      return null;
    }
  };
  const firstRetryStats = await syncNoteWithAnki({
    notePath: "Retry.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: retrySettings,
    client: retryClient
  });
  assert.equal(firstRetryStats.errors.length, 1);
  assert.equal(
    Object.values(retrySettings.internalCardState["Retry.md"]).some((e) => e.ankiId === 4321),
    true
  );

  const secondRetryStats = await syncNoteWithAnki({
    notePath: "Retry.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: retrySettings,
    client: retryClient
  });
  assert.deepEqual(secondRetryStats.errors, []);
  assert.equal(secondRetryStats.deleted, 1);
  assert.deepEqual(retrySettings.internalCardState["Retry.md"], {});
});

test("Occlusion Pass-2 Safety: avoids ID stealing via generic back placeholder in internal mode", async () => {
  const settings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  const client = createMockClient();

  const noteV1 = `#anki
~~~anki-occlusion
image: ![[imgA.png]]
mode: hide-all
rect: c1, left=0.1, top=0.1, width=0.2, height=0.2
~~~
`;
  await syncNoteWithAnki({
    notePath: "Occ.md",
    content: noteV1,
    vaultName: "Vault",
    settings,
    client
  });

  const noteV2 = `#anki
~~~anki-occlusion
image: ![[imgB.png]]
mode: hide-all
rect: c1, left=0.5, top=0.5, width=0.2, height=0.2
~~~

~~~anki-occlusion
image: ![[imgA.png]]
mode: hide-all
rect: c1, left=0.1, top=0.1, width=0.2, height=0.2
rect: c2, left=0.4, top=0.4, width=0.2, height=0.2
~~~
`;
  const stats = await syncNoteWithAnki({
    notePath: "Occ.md",
    content: noteV2,
    vaultName: "Vault",
    settings,
    client
  });

  assert.equal(stats.created, 1);
  assert.equal(stats.updated, 1);
  const stateEntries = Object.values(settings.internalCardState["Occ.md"]);
  const imgBEntry = stateEntries.find((e) => e.imageRef === "imgB.png");
  const imgAEntry = stateEntries.find((e) => e.imageRef === "imgA.png");
  assert.equal(imgAEntry.ankiId, 9000);
  assert.equal(imgBEntry.ankiId, 9001);
});

test("Inline deck directive does not hoist above YAML frontmatter or earlier cards", () => {
  const settings = cloneSettings();
  const note = `---
deck: Mathe::Analysis
tags: [anki]
---

Frage 1 :: Antwort 1

deck: Mathe::Lineare Algebra

Frage 2 :: Antwort 2

Lückentext ==oben==?
`;
  const parsed = parseNote(note, "Mathe.md", settings);
  assert.equal(parsed.cards.length, 3);
  assert.equal(parsed.cards[0].deckName, "Mathe::Analysis");
  assert.equal(parsed.cards[1].deckName, "Mathe::Lineare Algebra");
  assert.equal(parsed.cards[2].deckName, "Mathe::Lineare Algebra");
  assert.equal(parsed.deckName, "Mathe::Analysis");

  const yamlBeforeNote = `---
deck: Mathe::Analysis
tags: [anki]
---

Lücke ==vor inline deck==

deck: Mathe::Lineare Algebra

Frage 2 :: Antwort 2
`;
  const parsedClozeBefore = parseNote(yamlBeforeNote, "Mathe2.md", settings);
  assert.equal(parsedClozeBefore.cards[0].deckName, "Mathe::Analysis");
  assert.equal(parsedClozeBefore.cards[1].deckName, "Mathe::Lineare Algebra");
});

test("Inline code comments are preserved by findInlineCommentLine and applyAnkiIdsToNoteContent", () => {
  const settings = cloneSettings({ idStorageMode: "comment", commentOnSameLine: true });
  const content = "#anki\nFrage :: Antwort mit `<!--anki:99999-->`\n";
  const parsed = parseNote(content, "InlineCode.md", settings);
  assert.equal(parsed.cards.length, 1);
  assert.equal(parsed.cards[0].ankiId, null);
  assert.equal(parsed.cards[0].idCommentLine, null);

  const updated = applyAnkiIdsToNoteContent(
    content,
    [{ card: parsed.cards[0], ankiId: 12345 }],
    settings
  );
  assert.equal(updated, "#anki\nFrage :: Antwort mit `<!--anki:99999-->` <!--anki:12345-->\n");

  const multiLineInlineInQ = `#anki
Frage <!--anki:77777-->
?
Antwort
`;
  const parsedQ = parseNote(multiLineInlineInQ, "QComment.md", settings);
  assert.equal(parsedQ.cards.length, 1);
  assert.equal(parsedQ.cards[0].front, "Frage");
  assert.equal(parsedQ.cards[0].ankiId, 77777);
  assert.equal(parsedQ.cards[0].idCommentLine, 1);
});

test("Deleted note cleanup & duplicate card deletion avoid zombie cards", async () => {
  const { computeCardHash } = require("../src/parser");
  const movedHash = computeCardHash("basic", "Moved Q", "Moved A");
  const orphanHash = computeCardHash("basic", "Deleted Q", "Deleted A");

  // 1. Deleted note transfers moved card to existing note and deletes orphan with retry on error
  const settings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  settings.internalCardState["DeletedNote.md"] = {
    card_0: { ankiId: 1111, hash: movedHash, front: "Moved Q", back: "Moved A", cardIndex: 0 },
    card_1: { ankiId: 2222, hash: orphanHash, front: "Deleted Q", back: "Deleted A", cardIndex: 1 }
  };

  let failOnce = true;
  const deletedCalls = [];
  const client = {
    async deleteNotes(ids) {
      deletedCalls.push(ids);
      if (failOnce) {
        failOnce = false;
        throw new Error("Transient delete failure");
      }
      return null;
    }
  };

  const otherHashes = new Map([["Dest.md", new Set([movedHash])]]);
  const res1 = await cleanupDeletedNoteState({
    notePath: "DeletedNote.md",
    settings,
    client,
    globalActiveAnkiIds: new Set(),
    globalActiveCardHashes: new Set([movedHash]),
    otherNoteHashesByPath: otherHashes
  });
  assert.equal(res1.errors.length, 1);
  assert.equal(res1.deleted, 0);
  // Moved card transferred to Dest.md; DeletedNote.md retains only orphan 2222 for retry
  assert.equal(Object.values(settings.internalCardState["Dest.md"])[0].ankiId, 1111);
  assert.equal(Object.values(settings.internalCardState["DeletedNote.md"]).length, 1);
  assert.equal(Object.values(settings.internalCardState["DeletedNote.md"])[0].ankiId, 2222);

  const res2 = await cleanupDeletedNoteState({
    notePath: "DeletedNote.md",
    settings,
    client,
    globalActiveAnkiIds: new Set(),
    globalActiveCardHashes: new Set([movedHash]),
    otherNoteHashesByPath: otherHashes
  });
  assert.deepEqual(res2.errors, []);
  assert.equal(res2.deleted, 1);
  assert.deepEqual(deletedCalls, [[2222], [2222]]);
  assert.equal(settings.internalCardState["DeletedNote.md"], undefined);

  // 2. Duplicate card (same hash in NoteA and NoteB with distinct IDs): deleting from NoteA deletes NoteA's ID
  const dupSettings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  const dupHash = computeCardHash("basic", "Dup Q", "Dup A");
  dupSettings.internalCardState["NoteA.md"] = {
    card_0: { ankiId: 3001, hash: dupHash, type: "basic", front: "Dup Q", back: "Dup A", cardIndex: 0 }
  };
  dupSettings.internalCardState["NoteB.md"] = {
    card_0: { ankiId: 3002, hash: dupHash, type: "basic", front: "Dup Q", back: "Dup A", cardIndex: 0 }
  };
  const dupClient = createMockClient({
    3001: { noteId: 3001, modelName: "My-Anki Basic", fields: { Front: { value: "Dup Q" }, Back: { value: "Dup A" } }, tags: [], cards: [30010] },
    3002: { noteId: 3002, modelName: "My-Anki Basic", fields: { Front: { value: "Dup Q" }, Back: { value: "Dup A" } }, tags: [], cards: [30020] }
  });
  const dupStats = await syncNoteWithAnki({
    notePath: "NoteA.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: dupSettings,
    client: dupClient,
    globalActiveAnkiIds: new Set([3002]),
    globalActiveCardHashes: new Set([dupHash]),
    otherNoteHashesByPath: new Map([["NoteB.md", new Set([dupHash])]])
  });
  assert.equal(dupStats.deleted, 1);
  assert.equal(dupClient.notes.has(3001), false);
  assert.equal(dupClient.notes.has(3002), true);
});

test("Cloze Hardening: mixed explicit/auto IDs, c0 clamp, LaTeX brace protection, and ***bold italic***", () => {
  const settings = cloneSettings({ convertBoldTextToClozes: true });

  assert.deepEqual(processClozeText("==1;;Erster== und ==Zweiter==", settings), {
    hasCloze: true,
    convertedText: "{{c1::Erster}} und {{c2::Zweiter}}"
  });
  assert.deepEqual(processClozeText("==0;;Null==", settings), {
    hasCloze: true,
    convertedText: "{{c1::Null}}"
  });
  assert.deepEqual(processClozeText("Formel: $\\frac{{a}}{{b}}$", settings), {
    hasCloze: false,
    convertedText: "Formel: $\\frac{{a}}{{b}}$"
  });
  assert.deepEqual(processClozeText("Potenz: {{$2^{10}$}}", settings), {
    hasCloze: true,
    convertedText: "Potenz: {{c1::$2^{10}$}}"
  });
  assert.deepEqual(processClozeText("***bold italic*** und **echt**", settings), {
    hasCloze: true,
    convertedText: "***bold italic*** und {{c1::echt}}"
  });
});

test("Formatter Hardening: * lists with italics, multiplication, empty code blocks, and currency $", () => {
  const listHtml = formatMarkdownForAnki("* Punkt 1 mit *wichtig*\n* Punkt 2").html;
  assert.equal(listHtml, "<ul><li>Punkt 1 mit <em>wichtig</em></li><li>Punkt 2</li></ul>");

  const mathMultiply = formatMarkdownForAnki("Rechnung: 2 * 3 * 4").html;
  assert.equal(mathMultiply, "Rechnung: 2 * 3 * 4");

  const emptyBlockHtml = formatMarkdownForAnki("```\n```\nNormal text\n```js\nconst x = 1;\n```").html;
  assert.ok(emptyBlockHtml.includes('<div class="my-anki-code-block"><pre><code></code></pre></div>'));
  assert.ok(emptyBlockHtml.includes("Normal text"));
  assert.ok(emptyBlockHtml.includes('<code class="language-js">const x = 1;</code>'));

  const currencyPrefixHtml = formatMarkdownForAnki("Kostet $5 oder $10").html;
  assert.equal(currencyPrefixHtml, "Kostet $5 oder $10");
  const currencySuffixHtml = formatMarkdownForAnki("Kostet 5$ oder 10$").html;
  assert.equal(currencySuffixHtml, "Kostet 5$ oder 10$");

  const realMathHtml = formatMarkdownForAnki("Formel $E = mc^2$ und $\\frac{1}{2}$").html;
  assert.ok(realMathHtml.includes("\\(E = mc^2\\)"));
  assert.ok(realMathHtml.includes("\\(\\frac{1}{2}\\)"));
});

test("URL, DeckResolver, Separator, AnkiMobile & HTTP error fixes", async () => {
  // Port 80 preserved (not overwritten with :8765)
  assert.equal(normalizeHostToAnkiUrl("http://192.168.1.10:80"), "http://192.168.1.10");
  assert.equal(normalizeHostToAnkiUrl("192.168.1.10"), "http://192.168.1.10:8765");

  // Nested flashcard tag & deckPrefix + Standard & trailing slash ignored folder
  const nestedSettings = cloneSettings({
    flashcardTags: ["#uni/anki"],
    deckPrefix: "Studium",
    defaultDeck: "Standard",
    ignoredFolders: ["Templates/", "/Archive/"]
  });
  assert.equal(extractDeckFromTag("#uni/anki/Mathe/Analysis", nestedSettings), "Mathe::Analysis");
  assert.equal(resolveDeckName("Notiz.md", nestedSettings, {}), "Studium");
  assert.equal(isPathIgnored("Templates/Vorlage.md", nestedSettings), true);
  assert.equal(isPathIgnored("Archive/Alt.md", nestedSettings), true);

  // Separators: unmatched {{, inline math $A::B$, and space separator
  assert.deepEqual(splitSingleLineBySeparator("Was bedeutet {{ in Jinja :: Template", "::"), {
    front: "Was bedeutet {{ in Jinja",
    back: "Template"
  });
  assert.deepEqual(splitSingleLineBySeparator("Funktion $f: A::B$ :: Abbildung", "::"), {
    front: "Funktion $f: A::B$",
    back: "Abbildung"
  });
  assert.deepEqual(splitSingleLineBySeparator("Frage  -  Antwort", " - "), {
    front: "Frage",
    back: "Antwort"
  });

  // AnkiConnectClient.invoke throws clear HTTP error when fetch !res.ok
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    statusText: "Bad Gateway",
    async json() {
      return {};
    }
  });
  try {
    const client = new AnkiConnectClient(cloneSettings());
    await assert.rejects(() => client.version(), /HTTP 502 Bad Gateway/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Media upload is skipped for unchanged cards and retried when previously missing", async () => {
  const settings = cloneSettings({ idStorageMode: "internal", uploadMedia: true });
  let uploadCalls = 0;
  let mediaAvailable = false;

  const notes = new Map();
  let nextId = 5000;
  const client = {
    async createDeck() { return 1; },
    async notesInfo(ids) { return ids.map((id) => notes.get(id) || {}); },
    async addNote(note) {
      const id = nextId++;
      notes.set(id, {
        noteId: id,
        modelName: note.modelName,
        tags: note.tags,
        cards: [id * 10],
        fields: Object.fromEntries(Object.entries(note.fields).map(([k, v]) => [k, { value: v }]))
      });
      return id;
    },
    async updateNoteFields(id, fields) {
      const existing = notes.get(id);
      for (const [k, v] of Object.entries(fields)) existing.fields[k] = { value: v };
    },
    async addTags() {},
    async changeDeck() {},
    async deleteNotes() {},
    async storeMediaFile(filename) {
      uploadCalls++;
      return `_${filename}`;
    }
  };

  const resolveMedia = async () =>
    mediaAvailable ? { filename: "diagram.png", base64: "AAAA" } : null;

  const content = "#anki\nFrage :: ![[diagram.png]]\n";

  // 1st sync: image missing -> error recorded, mediaUploaded remains false
  const s1 = await syncNoteWithAnki({
    notePath: "MediaSkip.md",
    content,
    vaultName: "Vault",
    settings,
    client,
    resolveMediaBase64: resolveMedia
  });
  assert.equal(s1.errors.length, 1);
  assert.equal(uploadCalls, 0);

  // 2nd sync: image now exists -> upload succeeds, card fields updated with renamed file
  mediaAvailable = true;
  const s2 = await syncNoteWithAnki({
    notePath: "MediaSkip.md",
    content,
    vaultName: "Vault",
    settings,
    client,
    resolveMediaBase64: resolveMedia
  });
  assert.deepEqual(s2.errors, []);
  assert.equal(uploadCalls, 1);
  assert.equal(notes.get(5000).fields.Back.value, '<img src="_diagram.png">');

  // 3rd sync: unchanged card & unchanged fields -> storeMediaFile is NOT called again!
  const s3 = await syncNoteWithAnki({
    notePath: "MediaSkip.md",
    content,
    vaultName: "Vault",
    settings,
    client,
    resolveMediaBase64: resolveMedia
  });
  assert.deepEqual(s3.errors, []);
  assert.equal(s3.unchanged, 1);
  assert.equal(uploadCalls, 1);
});

test("Extended Formatter: tables, links, blockquotes, callouts, nested lists & underscore emphasis", () => {
  // 1. Markdown table with inline formatting in cells
  const tableHtml = formatMarkdownForAnki(
    "| Protokoll | Port |\n| --- | --- |\n| **HTTPS** | 443 |\n| `SSH` | 22 |"
  ).html;
  assert.equal(
    tableHtml,
    '<table class="my-anki-table"><thead><tr><th>Protokoll</th><th>Port</th></tr></thead><tbody><tr><td><strong>HTTPS</strong></td><td>443</td></tr><tr><td><code class="my-anki-inline-code">SSH</code></td><td>22</td></tr></tbody></table>'
  );

  // 2. Markdown links: safe protocols converted, javascript: rejected
  const linkHtml = formatMarkdownForAnki(
    "Siehe [Doku](https://example.com) und [Notiz](obsidian://open?vault=V&file=N) aber [XSS](javascript:alert(1))"
  ).html;
  assert.ok(linkHtml.includes('<a class="my-anki-link" href="https://example.com">Doku</a>'));
  assert.ok(
    linkHtml.includes(
      '<a class="my-anki-link" href="obsidian://open?vault=V&amp;file=N">Notiz</a>'
    )
  );
  assert.equal(linkHtml.includes("javascript:alert"), true);
  assert.equal(linkHtml.includes('href="javascript:'), false);

  // 3. Blockquote and Obsidian Callout
  const quoteHtml = formatMarkdownForAnki("> Erste Zeile\n> Zweite Zeile").html;
  assert.equal(
    quoteHtml,
    '<blockquote class="my-anki-blockquote">Erste Zeile<br>Zweite Zeile</blockquote>'
  );

  const calloutHtml = formatMarkdownForAnki("> [!note] Merkregel\n> Immer ==wichtig==").html;
  assert.equal(
    calloutHtml,
    '<div class="my-anki-callout my-anki-callout-note"><div class="my-anki-callout-title">Merkregel</div><div class="my-anki-callout-body">Immer <mark>wichtig</mark></div></div>'
  );

  // 4. Nested lists
  const nestedListHtml = formatMarkdownForAnki(
    "- Hauptpunkt 1\n  - Unterpunkt A\n  - Unterpunkt B\n- Hauptpunkt 2"
  ).html;
  assert.equal(
    nestedListHtml,
    "<ul><li>Hauptpunkt 1</li><ul><li>Unterpunkt A</li><li>Unterpunkt B</li></ul><li>Hauptpunkt 2</li></ul>"
  );

  // 5. Underscore emphasis without breaking snake_case identifiers
  const emphHtml = formatMarkdownForAnki(
    "Variable snake_case_name und __fett__ sowie _kursiv_!"
  ).html;
  assert.equal(
    emphHtml,
    "Variable snake_case_name und <strong>fett</strong> sowie <em>kursiv</em>!"
  );
});

test("Tag Validation & Per-Card Inline Tags: rejects numeric #1/#2026 and scopes card tags", () => {
  const settings = cloneSettings({ syncNoteTagsToAnki: true });

  const note = `#anki
#mathe

Was ist #1 in der Liste :: Nummer eins

Was ist Eigenwert? :: Skalare Lösung #schwer #klausur/teil1
`;
  const parsed = parseNote(note, "Tags.md", settings);
  assert.equal(parsed.eligible, true);
  assert.equal(parsed.cards.length, 2);

  // Numeric #1 is not treated as an Obsidian tag
  assert.equal(parsed.noteTags.includes("#1"), false);
  assert.ok(parsed.noteTags.includes("#mathe"));

  // Card 1 has only note-level tags (no #schwer leak)
  const p1 = buildAnkiNotePayload(parsed.cards[0], parsed.noteTags, "Vault", "Tags.md", settings);
  assert.deepEqual(p1.tags, ["obsidian", "mathe"]);

  // Card 2 receives its own tags and strips trailing tags from card back text
  assert.equal(parsed.cards[1].back, "Skalare Lösung");
  assert.deepEqual(parsed.cards[1].tags, ["#schwer", "#klausur/teil1"]);
  const p2 = buildAnkiNotePayload(parsed.cards[1], parsed.noteTags, "Vault", "Tags.md", settings);
  assert.deepEqual(p2.tags, ["obsidian", "mathe", "schwer", "klausur::teil1"]);
});

test("AnkiConnect Extensions: updateModels, sync, tag removals, dry-run preview & deferred deletions", async () => {
  // 1. updateModels & sync client calls
  const clientCalls = [];
  const existingModels = new Set(["My-Anki Basic"]);
  const rpcClient = new AnkiConnectClient(cloneSettings(), async (_url, bodyStr) => {
    const req = JSON.parse(bodyStr);
    clientCalls.push(req);
    if (req.action === "modelNames") return { result: Array.from(existingModels), error: null };
    if (req.action === "createModel") {
      existingModels.add(req.params.modelName);
      return { result: null, error: null };
    }
    return { result: null, error: null };
  });

  await rpcClient.updateModels();
  await rpcClient.sync();

  assert.equal(clientCalls.filter((c) => c.action === "createModel").length, 3);
  assert.equal(clientCalls.filter((c) => c.action === "updateModelStyling").length, 4);
  assert.equal(clientCalls.filter((c) => c.action === "updateModelTemplates").length, 4);
  assert.equal(clientCalls[clientCalls.length - 1].action, "sync");

  // 2. Tag removal removes only plugin-synced tags while preserving user-added Anki tags
  const settings = cloneSettings({ idStorageMode: "internal", syncTagRemovals: true });
  const tagCalls = [];
  const tagNotes = new Map([
    [
      8001,
      {
        noteId: 8001,
        modelName: "My-Anki Basic",
        tags: ["obsidian", "alt_tag", "user_custom_tag"],
        cards: [80010],
        fields: { Front: { value: "Q" }, Back: { value: "A" }, Context: { value: "" }, Source: { value: "" } }
      }
    ]
  ]);
  const tagClient = {
    async createDeck() { return 1; },
    async notesInfo(ids) { return ids.map((id) => tagNotes.get(id) || {}); },
    async addNote() { return 8001; },
    async addTags(ids, tags) { tagCalls.push({ action: "addTags", ids, tags }); },
    async removeTags(ids, tags) { tagCalls.push({ action: "removeTags", ids, tags }); },
    async updateNoteFields() {},
    async changeDeck() {},
    async deleteNotes() {}
  };

  await syncNoteWithAnki({
    notePath: "TagSync.md",
    content: "#anki\n#alt_tag\n\nQ :: A\n",
    vaultName: "Vault",
    settings,
    client: tagClient
  });
  // First sync tracked syncedTags: ["obsidian", "alt_tag"] via existing card match in Pass 1?
  // Wait: card wasn't in internalCardState yet, so simulate initial state after 1st sync:
  const noteKey = Object.keys(settings.internalCardState["TagSync.md"])[0];
  const createdId = settings.internalCardState["TagSync.md"][noteKey].ankiId;
  // Seed note in tagNotes as if created with user_custom_tag added in Anki:
  tagNotes.set(createdId, {
    noteId: createdId,
    modelName: "My-Anki Basic",
    tags: ["obsidian", "alt_tag", "user_custom_tag"],
    cards: [createdId * 10],
    fields: { Front: { value: "Q" }, Back: { value: "A" }, Context: { value: "" }, Source: { value: "" } }
  });

  // 2nd sync: #alt_tag removed, #neu_tag added; user_custom_tag must NOT be removed
  const tagUpdateStats = await syncNoteWithAnki({
    notePath: "TagSync.md",
    content: "#anki\n#neu_tag\n\nQ :: A\n",
    vaultName: "Vault",
    settings,
    client: tagClient
  });
  assert.equal(tagUpdateStats.updated, 1);
  assert.deepEqual(
    tagCalls.filter((c) => c.action === "removeTags"),
    [{ action: "removeTags", ids: [createdId], tags: "alt_tag" }]
  );
  assert.deepEqual(
    tagCalls.filter((c) => c.action === "addTags"),
    [{ action: "addTags", ids: [createdId], tags: "neu_tag" }]
  );

  // 3. previewNoteSyncDiff classifies new, updated, unchanged, toDelete without mutating settings
  const { computeCardHash } = require("../src/parser");
  const diffSettings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  diffSettings.internalCardState["Preview.md"] = {
    c0: {
      ankiId: 101,
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: computeCardHash("basic", "Unchanged Q", "Unchanged A"),
      front: "Unchanged Q",
      back: "Unchanged A",
      cardIndex: 0
    },
    c1: {
      ankiId: 102,
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: computeCardHash("basic", "Edited Q", "Old A"),
      front: "Edited Q",
      back: "Old A",
      cardIndex: 1
    },
    c2: {
      ankiId: 103,
      deckName: "Standard",
      modelName: "My-Anki Cloze",
      type: "cloze",
      hash: computeCardHash("cloze", "Removed {{c1::Cloze}}", ""),
      front: "Removed {{c1::Cloze}}",
      back: "",
      cardIndex: 2
    }
  };
  const beforeSnapshot = JSON.stringify(diffSettings);
  const diff = previewNoteSyncDiff({
    notePath: "Preview.md",
    content: "#anki\nUnchanged Q :: Unchanged A\nEdited Q :: New A\nBrand New Q :: Brand New A\n",
    vaultName: "Vault",
    settings: diffSettings
  });
  assert.equal(JSON.stringify(diffSettings), beforeSnapshot);
  assert.equal(diff.eligible, true);
  assert.deepEqual(diff.summary, { new: 1, updated: 1, unchanged: 1, toDelete: 1 });
  assert.deepEqual(
    diff.cards.map((c) => c.status),
    ["unchanged", "updated", "new"]
  );
  assert.equal(diff.toDelete[0].ankiId, 103);

  // 4. deferredDeletions collects orphans without deleting until confirmed
  const deferredList = [];
  const delCalls = [];
  const deferClient = createMockClient({
    101: { noteId: 101, modelName: "My-Anki Basic", tags: ["obsidian"], cards: [1010], fields: { Front: { value: "Unchanged Q" }, Back: { value: "Unchanged A" }, Context: { value: "" }, Source: { value: "" } } }
  });
  deferClient.deleteNotes = async (ids) => {
    delCalls.push(ids);
  };
  const deferStats = await syncNoteWithAnki({
    notePath: "Preview.md",
    content: "#anki\nUnchanged Q :: Unchanged A\n",
    vaultName: "Vault",
    settings: diffSettings,
    client: deferClient,
    deferredDeletions: deferredList
  });
  assert.equal(delCalls.length, 0);
  assert.equal(deferStats.deleted, 0);
  assert.equal(deferredList.length, 1);
  assert.deepEqual(
    deferredList[0].entries.map((e) => e.ankiId),
    [102, 103]
  );
  assert.ok(diffSettings.internalCardState["Preview.md"].preserved_102);
  assert.ok(diffSettings.internalCardState["Preview.md"].preserved_103);
});

test("Security & Hardening: SVG/HTML data-URI blocking, NUL-byte spoofing, URL scheme validation & IO templates", async () => {
  // 1. Unsafe image schemes & data URIs blocked; safe raster base64 and https allowed
  assert.equal(SAFE_DATA_IMAGE_URI_REGEX.test("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(SAFE_DATA_IMAGE_URI_REGEX.test("data:image/svg+xml,<svg onload=alert(1)>"), false);
  assert.equal(SAFE_DATA_IMAGE_URI_REGEX.test("data:text/html,<script>alert(1)</script>"), false);

  const imgSecRes = formatMarkdownForAnki(
    "![svg](data:image/svg+xml;base64,PHN2Zz4=) ![html](data:text/html,<h1>x</h1>) ![js](javascript:alert(1)) ![ok](data:image/png;base64,AAAA) ![web](https://example.com/a.png)"
  );
  assert.equal(imgSecRes.html.includes("data:image/svg+xml"), false);
  assert.equal(imgSecRes.html.includes("data:text/html"), false);
  assert.equal(imgSecRes.html.includes("javascript:"), false);
  assert.deepEqual(imgSecRes.mediaRefs, []);
  assert.ok(imgSecRes.html.includes('<img src="data:image/png;base64,AAAA" alt="ok">'));
  assert.ok(imgSecRes.html.includes('<img src="https://example.com/a.png" alt="web">'));

  // 2. Malformed link schemes blocked (e.g. `http:foo` without `//` or `javascript:`)
  const linkSec = formatMarkdownForAnki(
    "[bad](http:foo) [good](https://example.org/x) [mail](mailto:a@b.de)"
  ).html;
  assert.equal(linkSec.includes('href="http:foo"'), false);
  assert.ok(linkSec.includes('href="https://example.org/x"'));
  assert.ok(linkSec.includes('href="mailto:a@b.de"'));

  // 3. Null-byte placeholder spoofing cannot inject arbitrary placeholders
  const spoofMd = formatMarkdownForAnki("Hallo \x00HTML_PLACEHOLDER_0\x00 `code`").html;
  assert.equal(spoofMd.includes("\x00"), false);
  assert.equal(spoofMd.match(/<code\b/g).length, 1);

  const spoofCloze = processClozeText("Test \x00PROTECTED_CODE_0\x00 `secret` ==c==", cloneSettings());
  assert.equal(spoofCloze.convertedText.includes("\x00"), false);
  assert.equal(spoofCloze.convertedText.includes("`secret`"), true);

  // 4. Fenced code block class token sanitized
  const fenceRes = formatMarkdownForAnki('```js" onclick="alert(1)\nconsole.log(1)\n```').html;
  assert.equal(fenceRes.includes('class="language-js"'), true);
  assert.equal(fenceRes.includes('onclick="alert(1)"'), false);

  // 5. Image Occlusion templates use .textContent instead of .innerHTML in error script
  const ioModel = getModelDefinitions(cloneSettings()).find(
    (m) => m.modelName === "My-Anki Image Occlusion"
  );
  assert.ok(ioModel);
  assert.equal(ioModel.cardTemplates[0].Front.includes(".innerHTML"), false);
  assert.equal(ioModel.cardTemplates[0].Back.includes(".innerHTML"), false);
  assert.equal(ioModel.cardTemplates[0].Front.includes(".textContent ="), true);
  assert.equal(ioModel.cardTemplates[0].Back.includes(".textContent ="), true);

  // 6. normalizeHostToAnkiUrl rejects dangerous/non-HTTP schemes and AnkiConnectClient throws clearly
  assert.equal(normalizeHostToAnkiUrl("file:///etc/passwd"), "");
  assert.equal(normalizeHostToAnkiUrl("ftp://127.0.0.1:21"), "");
  assert.equal(normalizeHostToAnkiUrl("javascript:alert(1)"), "");
  assert.equal(normalizeHostToAnkiUrl("http://bad host"), "");
  assert.equal(normalizeHostToAnkiUrl("localhost:8765"), "http://localhost:8765");
  assert.equal(normalizeHostToAnkiUrl("[::1]:8765"), "http://[::1]:8765");

  const badClient = new AnkiConnectClient(cloneSettings({ ankiConnectUrl: "file:///etc/passwd" }));
  await assert.rejects(() => badClient.version(), /Ungültige AnkiConnect-URL/);
});

test("Parser & Table Bugfixes: end-of-line $$, multi-line tags, escaped pipes, code trigger tags, occlusion sanitization, YAML quotes", () => {
  const settings = cloneSettings({ syncNoteTagsToAnki: true });

  // 1. Math block closing at end of non-empty line (`E = mc^2 $$`) must close properly
  const mathNote = `#anki
$$
E = mc^2 $$

Wichtige Karte nach Math :: Antwort nach Math

$$
a^2 + b^2 = c^2
$$
`;
  const lines = mathNote.split("\n");
  const { lineInBlock } = computeBlockLines(lines, 1);
  assert.equal(lineInBlock[4], false);
  const parsedMath = parseNote(mathNote, "MathEndLine.md", settings);
  assert.equal(parsedMath.cards.length, 1);
  assert.equal(parsedMath.cards[0].front, "Wichtige Karte nach Math");
  assert.equal(parsedMath.cards[0].back, "Antwort nach Math");

  // 2. Multi-line card trailing tags on their own final line are stripped from card back
  const multiTagNote = `#anki
Was ist DNS?
?
Domain Name System
#netzwerke #klausur
`;
  const parsedMultiTag = parseNote(multiTagNote, "MultiTag.md", settings);
  assert.equal(parsedMultiTag.cards.length, 1);
  assert.equal(parsedMultiTag.cards[0].back, "Domain Name System");
  assert.deepEqual(parsedMultiTag.cards[0].tags, ["#netzwerke", "#klausur"]);

  // Trailing sentence punctuation prevents accidental stripping of mid-sentence tag
  const punctNote = `#anki
Hinweis
?
Siehe #netzwerke.
`;
  const parsedPunct = parseNote(punctNote, "Punct.md", settings);
  assert.equal(parsedPunct.cards[0].back, "Siehe #netzwerke.");
  assert.deepEqual(parsedPunct.cards[0].tags, ["#netzwerke"]);

  // 3. stripTriggerTagsFromCardText preserves `#anki` / `#flashcards` inside code spans/blocks
  const codeTriggerNote = `#anki
Wie markiert man Karten? :: Mit \`#anki\` im Kopfbereich

\`\`\`md
#flashcards
Beispiel :: Karte
\`\`\`
`;
  const parsedCodeTrigger = parseNote(codeTriggerNote, "CodeTrigger.md", settings);
  assert.equal(parsedCodeTrigger.cards.length, 1);
  assert.equal(parsedCodeTrigger.cards[0].back, "Mit `#anki` im Kopfbereich");

  // 4. serializeOcclusionBlock sanitizes newlines and fence breakers in header/extra/imageRef
  const serializedOcc = serializeOcclusionBlock({
    imageRef: "img\n.png",
    header: "Zeile 1\n~~~\nZeile 2",
    extra: "Info\r\n```js",
    mode: "hide-one",
    rects: [{ shape: "rect", clozeNum: 1, left: 0.1, top: 0.2, width: 0.3, height: 0.4 }]
  });
  assert.equal(serializedOcc.split("\n").filter((l) => l === "~~~").length, 1);
  const reparsedOcc = parseOcclusionBlock(
    serializedOcc.split("\n").slice(1, -1).join("\n")
  );
  assert.ok(reparsedOcc);
  assert.equal(reparsedOcc.header, "Zeile 1  Zeile 2");
  assert.equal(reparsedOcc.extra, "Info js");
  assert.equal(reparsedOcc.extra.includes("```"), false);

  // 5. YAML double-quoted deck with escaped quotes round-trips cleanly & normalizeDeckString strips newlines
  const quotedDeckNote = `---
deck: "Kapitel 1: \\"Test\\" / Unterthema"
tags: [anki]
---
Frage :: Antwort
`;
  const parsedQuoted = parseNote(quotedDeckNote, "Quoted.md", settings);
  assert.equal(parsedQuoted.deckName, 'Kapitel 1: "Test"::Unterthema');
  assert.equal(normalizeDeckString("A\nB / C\rD"), "A B::C D");

  // 6. Escaped pipe `\|` inside Markdown table cell stays inside the cell
  const escapedTableHtml = formatMarkdownForAnki(
    "| Ausdruck | Bedeutung |\n| --- | --- |\n| `a \\| b` | A \\| B \\||"
  ).html;
  assert.ok(escapedTableHtml.includes("<td>A | B |</td>"));
});

test("Sync Stability: deferredDeletions + Pass-4 cross-note adoption, legacy string IDs & preview tag diffs", async () => {
  const { computeCardHash } = require("../src/parser");

  // 1. Card removed in Note A and adopted in Note B during same syncAllNotes run must NOT be deleted
  const settings = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  const movedHash = computeCardHash("basic", "Wohin?", "Nach B");
  settings.internalCardState["A.md"] = {
    card_0: {
      ankiId: "101", // Also verifies legacy string ID normalization
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: movedHash,
      front: "Wohin?",
      back: "Nach B",
      cardIndex: 0
    }
  };

  const deletedBatches = [];
  const client = createMockClient({
    101: {
      noteId: 101,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [1010],
      fields: { Front: { value: "Wohin?" }, Back: { value: "Nach B" }, Context: { value: "" }, Source: { value: "" } }
    }
  });
  client.deleteNotes = async (ids) => {
    deletedBatches.push(ids);
  };

  const deferredDeletions = [];
  await syncNoteWithAnki({
    notePath: "A.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings,
    client,
    otherNoteHashesByPath: new Map([["B.md", new Set([movedHash])]]),
    deferredDeletions
  });
  assert.equal(deferredDeletions.length, 0);
  assert.equal(Object.values(settings.internalCardState["B.md"])[0].ankiId, 101);

  // Even when a deleted entry IS deferred first (before target note B is scanned),
  // if Note B later adopts 202 via Pass 4 into its active state, filterDeferredDeletions excludes 202.
  const settings2 = cloneSettings({ idStorageMode: "internal", deleteOrphanedCards: true });
  const orphanDeferred = [];
  settings2.internalCardState["C.md"] = {
    card_0: {
      ankiId: "202",
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: movedHash,
      front: "Wohin?",
      back: "Nach B",
      cardIndex: 0
    }
  };
  await syncNoteWithAnki({
    notePath: "C.md",
    content: "#anki\n",
    vaultName: "Vault",
    settings: settings2,
    client: createMockClient(),
    deferredDeletions: orphanDeferred
  });
  assert.equal(orphanDeferred.length, 1);
  // Note B adopts 202 via Pass 4 (not yet in global hashes during C's sync):
  await syncNoteWithAnki({
    notePath: "B.md",
    content: "#anki\nWohin? :: Nach B\n",
    vaultName: "Vault",
    settings: settings2,
    client: createMockClient({
      202: {
        noteId: 202,
        modelName: "My-Anki Basic",
        tags: ["obsidian"],
        cards: [2020],
        fields: { Front: { value: "Wohin?" }, Back: { value: "Nach B" }, Context: { value: "" }, Source: { value: "" } }
      }
    }),
    deferredDeletions: orphanDeferred
  });
  const filtered = filterDeferredDeletions(orphanDeferred, settings2.internalCardState);
  assert.deepEqual(filtered.uniqueIds, []);
  assert.equal(filtered.filteredItems.length, 0);

  // 2. previewNoteSyncDiff marks tag additions & removals as "updated" when syncedTags is present
  const tagDiffSettings = cloneSettings({
    idStorageMode: "internal",
    syncNoteTagsToAnki: true,
    syncTagRemovals: true
  });
  tagDiffSettings.internalCardState["TagDiff.md"] = {
    card_0: {
      ankiId: "303",
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: computeCardHash("basic", "Q", "A"),
      front: "Q",
      back: "A",
      cardIndex: 0,
      syncedTags: ["obsidian", "alt_tag"]
    }
  };
  const addedDiff = previewNoteSyncDiff({
    notePath: "TagDiff.md",
    content: "#anki\n#alt_tag #neu_tag\nQ :: A\n",
    vaultName: "Vault",
    settings: tagDiffSettings
  });
  assert.equal(addedDiff.cards[0].status, "updated");

  const removedDiff = previewNoteSyncDiff({
    notePath: "TagDiff.md",
    content: "#anki\nQ :: A\n",
    vaultName: "Vault",
    settings: tagDiffSettings
  });
  assert.equal(removedDiff.cards[0].status, "updated");

  const sameDiff = previewNoteSyncDiff({
    notePath: "TagDiff.md",
    content: "#anki\n#alt_tag\nQ :: A\n",
    vaultName: "Vault",
    settings: tagDiffSettings
  });
  assert.equal(sameDiff.cards[0].status, "unchanged");

  // 3. Plugin lifecycle helpers (saveSettings serialization, vault rename/delete queue, executeDeferredDeletions)
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "obsidian") {
      return {
        Plugin: class {},
        Modal: class {},
        PluginSettingTab: class {},
        Platform: { isMobile: false }
      };
    }
    return origLoad.apply(this, arguments);
  };
  let MyAnkiSyncPlugin;
  try {
    delete require.cache[require.resolve("../src/plugin")];
    MyAnkiSyncPlugin = require("../src/plugin");
  } finally {
    Module._load = origLoad;
  }

  const plugin = new MyAnkiSyncPlugin();
  plugin.isUnloaded = false;
  plugin.settings = cloneSettings();
  const savedSnapshots = [];
  let inFlightSaves = 0;
  let maxConcurrentSaves = 0;
  plugin.saveData = async (data) => {
    inFlightSaves++;
    maxConcurrentSaves = Math.max(maxConcurrentSaves, inFlightSaves);
    await new Promise((r) => setTimeout(r, 10));
    savedSnapshots.push(JSON.parse(JSON.stringify(data.pendingOfflineNotes)));
    inFlightSaves--;
  };

  plugin.settings.pendingOfflineNotes = ["One.md"];
  const pSave1 = plugin.saveSettings();
  plugin.settings.pendingOfflineNotes = ["One.md", "Two.md"];
  const pSave2 = plugin.saveSettings();
  await Promise.all([pSave1, pSave2]);
  assert.equal(maxConcurrentSaves, 1);
  assert.equal(savedSnapshots.length, 2);

  // executeDeferredDeletions skips adopted IDs and deletes genuine orphans only
  plugin.settings.internalCardState = {
    "Old.md": { preserved_501: { ankiId: 501 }, preserved_502: { ankiId: 502 } },
    "New.md": { card_0_abc: { ankiId: 501 } }
  };
  const actualDeleted = [];
  const delOut = await plugin.executeDeferredDeletions(
    { deleteNotes: async (ids) => actualDeleted.push(...ids) },
    [{ notePath: "Old.md", entries: [{ ankiId: 501 }, { ankiId: 502 }], isDeletedNote: true }],
    []
  );
  assert.equal(delOut.deleted, 1);
  assert.deepEqual(actualDeleted, [502]);
});

test("Regression Fixes: parser, formatter, deckResolver, ankiConnect, and plugin lifecycle", async () => {
  const settings = cloneSettings();

  // 1. CommonMark backtick inline code span at line start (```code``` :: answer)
  const backtickCardNote = `#anki
\`\`\`code\`\`\` :: Antwort auf Inline-Code
Nächste Frage :: Nächste Antwort
`;
  const parsedBacktick = parseNote(backtickCardNote, "Backtick.md", settings);
  assert.equal(parsedBacktick.cards.length, 2);
  assert.equal(parsedBacktick.cards[0].front, "```code```");
  assert.equal(parsedBacktick.cards[0].back, "Antwort auf Inline-Code");
  assert.equal(parsedBacktick.cards[1].front, "Nächste Frage");

  const fmtBacktick = formatMarkdownForAnki("```code``` und normaler Text");
  assert.equal(
    fmtBacktick.html,
    '<code class="my-anki-inline-code">code</code> und normaler Text'
  );

  // 2. LaTeX line break `\\$$` closes multi-line math blocks properly while `\$$` stays escaped
  const latexBreakNote = `#anki
$$
a = 1 \\\\
b = 2 \\\\$$

Karte nach LaTeX-Umbruch :: Antwort
`;
  const parsedLatexBreak = parseNote(latexBreakNote, "LatexBreak.md", settings);
  assert.equal(parsedLatexBreak.cards.length, 1);
  assert.equal(parsedLatexBreak.cards[0].front, "Karte nach LaTeX-Umbruch");

  // 3. Existing Anki cloze wrapping LaTeX braces {{c1::$\frac{{a}}{{b}}$}} is NOT double-wrapped
  const clozeMath = processClozeText("Bruch: {{c1::$\\frac{{a}}{{b}}$}}", settings);
  assert.deepEqual(clozeMath, {
    hasCloze: true,
    convertedText: "Bruch: {{c1::$\\frac{{a}}{{b}}$}}"
  });

  // 4. Empty custom cloze prefix / non-string clozePatterns entry safety
  const badClozeSettings = cloneSettings({
    clozePatterns: ["[123;;]answer[;;hint]}}", 42, null]
  });
  const safeCloze = processClozeText("Test ==ok==", badClozeSettings);
  assert.deepEqual(safeCloze, { hasCloze: true, convertedText: "Test {{c1::ok}}" });

  // 5. UTF-8 BOM frontmatter, YAML key with spaces after tags, inline math #tag masking, whitespace separator fallback
  const bomNote = `\uFEFF---
tags:
  - anki
my deck key: ignored
deck: Uni -> Informatik
---
Formel $x_{#a} + #1$ und Text

Frage :: Antwort
`;
  const wsSepSettings = cloneSettings({
    singleLineSeparator: "   ",
    singleLineReversedSeparator: "\t"
  });
  const parsedBom = parseNote(bomNote, "Bom.md", wsSepSettings);
  assert.equal(parsedBom.eligible, true);
  assert.equal(parsedBom.deckName, "Uni::Informatik");
  assert.equal(parsedBom.noteTags.includes("#a"), false);
  assert.equal(parsedBom.cards.length, 1);
  assert.equal(parsedBom.cards[0].front, "Frage");

  // 6. checkNoteEligibility with empty tag entries returns exact matching matchedTag & deckPrefix/defaultDeck normalization
  const elig = checkNoteEligibility("Note.md", ["", null, "#anki/Mathe"], settings);
  assert.deepEqual(elig, { eligible: true, matchedTag: "#anki/Mathe" });

  const normDeckSettings = cloneSettings({
    deckPrefix: "Uni -> Semester 3",
    defaultDeck: "Basis / Karten"
  });
  assert.equal(resolveDeckName("Note.md", normDeckSettings, {}), "Uni::Semester 3::Basis::Karten");
  assert.equal(isPathIgnored("/Templates/Test.md", settings), true);

  // 7. Underscore emphasis inside clozes while keeping snake_case intact
  const clozeEmphHtml = formatMarkdownForAnki(
    "{{c1::_kursiv_}} und {{c2::__fett__}} sowie snake_case_name"
  ).html;
  assert.equal(
    clozeEmphHtml,
    "{{c1::<em>kursiv</em>}} und {{c2::<strong>fett</strong>}} sowie snake_case_name"
  );

  // 8. AnkiConnectClient rejects {} / [] non-RPC responses and masks credentials in error messages
  assert.equal(
    sanitizeUrlForDisplay("http://user:secret@127.0.0.1:8765/"),
    "http://***:***@127.0.0.1:8765"
  );
  const badRpcClient = new AnkiConnectClient(cloneSettings(), async () => ({}));
  await assert.rejects(() => badRpcClient.version(), /Ungültige Antwort von AnkiConnect/);
  const arrRpcClient = new AnkiConnectClient(cloneSettings(), async () => []);
  await assert.rejects(() => arrRpcClient.version(), /Ungültige Antwort von AnkiConnect/);
  const credFailClient = new AnkiConnectClient(
    cloneSettings({ ankiConnectUrl: "http://alice:hunter2@127.0.0.1:8765" }),
    async () => {
      throw new Error("ECONNREFUSED");
    }
  );
  await assert.rejects(
    () => credFailClient.version(),
    (err) => !err.message.includes("hunter2") && err.message.includes("***:***@127.0.0.1:8765")
  );

  // 9. syncNoteWithAnki preserves otherState on notesInfo failure & doesn't mutate payload.fields when fieldsMatchExisting is false
  const { computeCardHash } = require("../src/parser");
  const movedHash = computeCardHash("basic", "Moved Q", "Moved A");
  const stateFailSettings = cloneSettings({ idStorageMode: "internal" });
  stateFailSettings.internalCardState["Source.md"] = {
    card_0: { ankiId: 4444, hash: movedHash, front: "Moved Q", back: "Moved A", cardIndex: 0 }
  };
  await assert.rejects(
    () =>
      syncNoteWithAnki({
        notePath: "Target.md",
        content: "#anki\nMoved Q :: Moved A\n",
        vaultName: "Vault",
        settings: stateFailSettings,
        client: createMockClient(
          {},
          {
            notesInfo: async () => {
              throw new Error("Network down");
            }
          }
        )
      }),
    /Network down/
  );
  assert.ok(stateFailSettings.internalCardState["Source.md"].card_0);

  const mediaContextSettings = cloneSettings({
    idStorageMode: "internal",
    includeHeadingContext: true,
    uploadMedia: true
  });
  const mediaHash = computeCardHash("basic", "Bildfrage", "![[pic.png]]");
  mediaContextSettings.internalCardState["MediaCtx.md"] = {
    card_0: {
      ankiId: 5555,
      deckName: "Standard",
      modelName: "My-Anki Basic",
      type: "basic",
      hash: mediaHash,
      front: "Bildfrage",
      back: "![[pic.png]]",
      cardIndex: 0,
      mediaUploaded: true,
      mediaNameMap: { "pic.png": "_pic.png" }
    }
  };
  const mediaCtxClient = createMockClient({
    5555: {
      noteId: 5555,
      modelName: "My-Anki Basic",
      tags: ["obsidian"],
      cards: [55550],
      fields: {
        Front: { value: "Bildfrage" },
        Back: { value: '<img src="_pic.png">' },
        Context: { value: "OldContext" },
        Source: { value: "" }
      }
    }
  });
  let reuploadCount = 0;
  mediaCtxClient.storeMediaFile = async (filename) => {
    reuploadCount++;
    return `_${filename}`;
  };
  await syncNoteWithAnki({
    notePath: "MediaCtx.md",
    content: "#anki\n# NewSection\nBildfrage :: ![[pic.png]]\n",
    vaultName: "Vault",
    settings: mediaContextSettings,
    client: mediaCtxClient,
    resolveMediaBase64: async () => ({ filename: "pic.png", base64: "AAAA" })
  });
  assert.equal(reuploadCount, 1);
  assert.equal(mediaCtxClient.notes.get(5555).fields.Back.value, '<img src="_pic.png">');

  // 10. Plugin loadSettings safety, applyVaultRenameEvent self/root-folder safety & findVaultMediaFile relative path resolution
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "obsidian") {
      return {
        Plugin: class {},
        Modal: class {},
        PluginSettingTab: class {},
        Platform: { isMobile: false }
      };
    }
    return origLoad.apply(this, arguments);
  };
  let MyAnkiSyncPlugin;
  try {
    delete require.cache[require.resolve("../src/plugin")];
    MyAnkiSyncPlugin = require("../src/plugin");
  } finally {
    Module._load = origLoad;
  }

  const plugin = new MyAnkiSyncPlugin();
  plugin.loadData = async () =>
    JSON.parse(
      '{"__proto__":{"polluted":true},"flashcardTags":"corrupted","internalCardState":["bad"]}'
    );
  await plugin.loadSettings();
  assert.equal({}.polluted, undefined);
  assert.deepEqual(plugin.settings.flashcardTags, DEFAULT_SETTINGS.flashcardTags);
  assert.deepEqual(plugin.settings.internalCardState, {});
  plugin.settings.flashcardTags.push("#custom");
  assert.equal(DEFAULT_SETTINGS.flashcardTags.includes("#custom"), false);

  plugin.settings.internalCardState["Note.md"] = { c0: { ankiId: 1 } };
  assert.equal(plugin.applyVaultRenameEvent({ path: "Note.md", extension: "md" }, "Note.md"), false);
  assert.ok(plugin.settings.internalCardState["Note.md"]);

  plugin.settings.internalCardState["Sub/A.md"] = { c0: { ankiId: 2 } };
  assert.equal(plugin.applyVaultRenameEvent({ path: "/", children: [] }, "Sub"), true);
  assert.ok(plugin.settings.internalCardState["A.md"]);

  const targetPic = { path: "Attachments/pic.png", name: "pic.png" };
  plugin.app = {
    metadataCache: { getFirstLinkpathDest: () => null },
    vault: { getFiles: () => [targetPic] }
  };
  assert.equal(plugin.findVaultMediaFile("../Attachments/pic.png", "Notes/Sub.md"), targetPic);
  assert.equal(plugin.findVaultMediaFile("../../etc/passwd", "Notes/Sub.md"), null);
});

test("Production Stability: timeouts, error classification, batch chunking, tag dedup, debounced save & fault-isolated sync", async () => {
  // 1. AnkiConnectClient per-action timeouts & error flags
  const recordedTimeouts = [];
  const timeoutClient = new AnkiConnectClient(
    cloneSettings(),
    async (_url, bodyStr, timeoutMs) => {
      const req = JSON.parse(bodyStr);
      recordedTimeouts.push({ action: req.action, timeoutMs });
      return { result: null, error: null };
    }
  );
  await timeoutClient.version();
  await timeoutClient.storeMediaFile("a.png", "AAAA");
  await timeoutClient.sync();
  assert.deepEqual(recordedTimeouts, [
    { action: "version", timeoutMs: 15000 },
    { action: "storeMediaFile", timeoutMs: 30000 },
    { action: "sync", timeoutMs: 60000 }
  ]);

  const badUrlClient = new AnkiConnectClient(cloneSettings({ ankiConnectUrl: "ftp://bad" }));
  await assert.rejects(() => badUrlClient.version(), (err) => err.isConfigError === true);

  const connErrClient = new AnkiConnectClient(cloneSettings(), async () => {
    throw new Error("ECONNREFUSED");
  });
  await assert.rejects(() => connErrClient.version(), (err) => err.isConnectionError === true);

  const apiErrClient = new AnkiConnectClient(cloneSettings(), async () => ({
    result: null,
    error: "duplicate"
  }));
  await assert.rejects(() => apiErrClient.version(), (err) => err.isAnkiConnectError === true);

  // 2. Batch chunking (450 IDs -> 200 + 200 + 50) for notesInfo, deleteNotes, and changeDeck
  const batchCalls = [];
  const batchClient = new AnkiConnectClient(cloneSettings(), async (_url, bodyStr) => {
    const req = JSON.parse(bodyStr);
    batchCalls.push({ action: req.action, params: req.params });
    if (req.action === "notesInfo") {
      return {
        result: req.params.notes.map((id) => ({ noteId: id })),
        error: null
      };
    }
    return { result: null, error: null };
  });
  const ids450 = Array.from({ length: 450 }, (_, i) => i + 1);
  const infos450 = await batchClient.notesInfo(ids450);
  assert.equal(infos450.length, 450);
  await batchClient.deleteNotes(ids450);
  await batchClient.changeDeck(ids450, "TargetDeck");

  assert.deepEqual(
    batchCalls.filter((c) => c.action === "notesInfo").map((c) => c.params.notes.length),
    [200, 200, 50]
  );
  assert.deepEqual(
    batchCalls.filter((c) => c.action === "deleteNotes").map((c) => c.params.notes.length),
    [200, 200, 50]
  );
  assert.deepEqual(
    batchCalls.filter((c) => c.action === "changeDeck").map((c) => c.params.cards.length),
    [200, 200, 50]
  );

  // 3. buildAnkiNotePayload tag normalization & case-insensitive deduplication
  const tagNormSettings = cloneSettings({ defaultAnkiTags: ["Obsidian"], syncNoteTagsToAnki: true });
  const tagPayload = buildAnkiNotePayload(
    {
      type: "basic",
      front: "Q",
      back: "A",
      deckName: "Standard",
      tags: ["#//Uni//Mathe/", "#mathe", "#MATHE"]
    },
    ["#obsidian", "#Uni/Mathe"],
    "Vault",
    "Note.md",
    tagNormSettings
  );
  assert.deepEqual(tagPayload.tags, ["Obsidian", "Uni::Mathe", "mathe"]);

  // 4. syncNoteWithAnki: ensuredDecks prevents duplicate createDeck & write failure preserves state
  const deckCacheCalls = [];
  const cachedClient = createMockClient();
  const origCreateDeck = cachedClient.createDeck.bind(cachedClient);
  cachedClient.createDeck = async (d) => {
    deckCacheCalls.push(d);
    return origCreateDeck(d);
  };
  const ensuredDecks = new Set();
  const noteSettings = cloneSettings({ idStorageMode: "comment" });
  await syncNoteWithAnki({
    notePath: "N1.md",
    content: "#anki\nQ1 :: A1\n",
    vaultName: "Vault",
    settings: noteSettings,
    client: cachedClient,
    ensuredDecks
  });
  const writeFailStats = await syncNoteWithAnki({
    notePath: "N2.md",
    content: "#anki\nQ2 :: A2\n",
    vaultName: "Vault",
    settings: noteSettings,
    client: cachedClient,
    ensuredDecks,
    writeUpdatedNoteContent: async () => {
      throw new Error("Disk read-only");
    }
  });
  assert.deepEqual(deckCacheCalls, ["Standard"]);
  assert.equal(writeFailStats.errors.length, 1);
  assert.match(writeFailStats.errors[0], /Disk read-only/);
  assert.equal(Object.keys(noteSettings.internalCardState["N2.md"]).length, 1);

  // 5. Plugin lifecycle: saveSettingsDebounced, onunload modal cleanup + flush, error classification & fault-isolated syncAllNotes
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "obsidian") {
      return {
        Plugin: class {},
        Modal: class {},
        PluginSettingTab: class {},
        MarkdownView: class {},
        Notice: class {},
        Platform: { isMobile: false }
      };
    }
    return origLoad.apply(this, arguments);
  };
  let MyAnkiSyncPlugin;
  try {
    delete require.cache[require.resolve("../src/plugin")];
    MyAnkiSyncPlugin = require("../src/plugin");
  } finally {
    Module._load = origLoad;
  }

  const plugin = new MyAnkiSyncPlugin();
  plugin.isUnloaded = false;
  plugin.isSyncing = false;
  plugin._saveQueue = Promise.resolve();
  plugin._pendingVaultEvents = [];
  plugin._openModals = new Set();
  plugin.settings = cloneSettings();

  let saveCount = 0;
  plugin.saveData = async () => {
    saveCount++;
  };

  plugin.saveSettingsDebounced(20);
  plugin.saveSettingsDebounced(20);
  plugin.saveSettingsDebounced(20);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(saveCount, 1);

  let modalClosed = false;
  const fakeModal = {
    open() {},
    close() {
      modalClosed = true;
      if (this.onClose) this.onClose();
    },
    onClose() {}
  };
  plugin.openTrackedModal(fakeModal);
  assert.equal(plugin._openModals.size, 1);
  plugin.saveSettingsDebounced(500);
  plugin.onunload();
  await plugin._saveQueue;
  assert.equal(modalClosed, true);
  assert.equal(plugin._openModals.size, 0);
  assert.equal(saveCount, 2);

  // Reset for syncSingleNote / syncAllNotes tests
  plugin.isUnloaded = false;
  plugin.settings = cloneSettings({ autoSyncAnkiWeb: false });
  plugin.app = {
    workspace: { getActiveViewOfType: () => null },
    vault: {
      getName: () => "Vault",
      getMarkdownFiles: () => [
        { path: "Bad.md", basename: "Bad", extension: "md" },
        { path: "Good.md", basename: "Good", extension: "md" }
      ],
      read: async (f) => {
        if (f.path === "Bad.md") return "#anki\nQ1 :: A1\n";
        if (f.path === "Good.md") return "#anki\nQ2 :: A2\n";
        return "";
      }
    }
  };

  // syncSingleNote: AnkiConnect error must NOT queue offline, connection error MUST queue offline
  plugin.createAnkiClient = () => ({
    async ensureModels() {
      const e = new Error("Model error");
      e.isAnkiConnectError = true;
      throw e;
    }
  });
  await plugin.syncSingleNote({ path: "Bad.md", basename: "Bad", extension: "md" }, true);
  assert.deepEqual(plugin.settings.pendingOfflineNotes, []);

  plugin.createAnkiClient = () => ({
    async ensureModels() {
      const e = new Error("Connection refused");
      e.isConnectionError = true;
      throw e;
    }
  });
  await plugin.syncSingleNote({ path: "Bad.md", basename: "Bad", extension: "md" }, true);
  assert.deepEqual(plugin.settings.pendingOfflineNotes, ["Bad.md"]);

  // syncAllNotes: note-level non-connection error on Bad.md does not prevent Good.md from syncing
  const syncedDecks = [];
  let addCount = 0;
  plugin.app.vault.read = async (f) => {
    if (f.path === "Bad.md") return "#anki\ndeck: BadDeck\nQ1 :: A1\n";
    if (f.path === "Good.md") return "#anki\ndeck: GoodDeck\nQ2 :: A2\n";
    return "";
  };
  plugin.createAnkiClient = () => ({
    async ensureModels() {},
    async createDeck(d) {
      syncedDecks.push(d);
      if (d === "BadDeck") {
        const e = new Error("Deck API error");
        e.isAnkiConnectError = true;
        throw e;
      }
    },
    async notesInfo() {
      return [];
    },
    async addNote() {
      addCount++;
      return 7002;
    }
  });
  await plugin.syncAllNotes();
  assert.deepEqual(syncedDecks, ["BadDeck", "GoodDeck"]);
  assert.ok(plugin.settings.internalCardState["Good.md"]);
  assert.equal(Object.values(plugin.settings.internalCardState["Good.md"])[0].ankiId, 7002);

  // syncAllNotes: connection error aborts immediately without proceeding to Good.md
  const connAbortDecks = [];
  plugin.settings.internalCardState = {};
  plugin.createAnkiClient = () => ({
    async ensureModels() {},
    async createDeck(d) {
      connAbortDecks.push(d);
      const e = new Error("Connection lost");
      e.isConnectionError = true;
      throw e;
    }
  });
  await plugin.syncAllNotes();
  assert.deepEqual(connAbortDecks, ["BadDeck"]);
  assert.equal(plugin.settings.internalCardState["Good.md"], undefined);
});
