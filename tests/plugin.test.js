const test = require("node:test");
const assert = require("node:assert/strict");

const { DEFAULT_SETTINGS } = require("../src/settings");
const { resolveDeckName, normalizeDeckString } = require("../src/deckResolver");
const {
  parseNote,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  processClozeText,
  extractAndStripAnkiComment,
  extractCommentIdsFromContent,
  stripAnkiCommentsFromContent
} = require("../src/parser");
const { formatMarkdownForAnki } = require("../src/formatter");
const {
  AnkiConnectClient,
  buildAnkiNotePayload,
  resolveAnkiConnectUrl,
  buildAnkiMobileUrlScheme,
  syncNoteWithAnki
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

test("Mobile & Homeserver Sync: resolves IP address and AnkiMobile URL scheme", () => {
  const settings = cloneSettings({
    syncTarget: "homeserver",
    mobileServerIp: "192.168.178.50"
  });

  assert.equal(
    resolveAnkiConnectUrl(settings, false),
    "http://192.168.178.50:8765"
  );

  const mobileSettings = cloneSettings({
    syncTarget: "desktop",
    mobileServerIp: "10.0.0.42:9999"
  });
  // When running on mobile (isMobilePlatform = true), uses mobileServerIp automatically
  assert.equal(
    resolveAnkiConnectUrl(mobileSettings, true),
    "http://10.0.0.42:9999"
  );

  const iPadUrl = buildAnkiMobileUrlScheme(
    {
      deckName: "Verteilte-Systeme 1",
      modelName: "My-Anki Basic",
      fields: { Front: "Frage", Back: "Antwort" },
      tags: ["obsidian"]
    },
    mobileSettings
  );
  assert.match(iPadUrl, /^anki:\/\/x-callback-url\/addnote\?/);
  assert.match(iPadUrl, /deck=Verteilte-Systeme\+1/);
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
