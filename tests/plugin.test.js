const test = require("node:test");
const assert = require("node:assert/strict");

const { DEFAULT_SETTINGS } = require("../src/settings");
const { resolveDeckName } = require("../src/deckResolver");
const {
  parseNote,
  parseOcclusionBlock,
  serializeOcclusionBlock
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

test("Spaced Repetition Coexistence: handles both <!--SR:...--> and <!--anki:...--> in any order without duplicating cards", () => {
  const settings = cloneSettings();
  const content = `#anki
deck: 3. Semester / Verteilte-Systeme 1

Analogie Transparenz: ::: Wie ein Fenster
<!--SR:!fsrs,2026-11-11T23:00:04.586Z,0,1.2931,5.11217071,1,1,0,0,2026-11-11T22:54:04.586Z!2000-01-01,1,250-->
<!--anki:1794437661084-->

Mehrzeilige Karte
?
Antwort hier
<!--anki:1794437661032-->
<!--SR:!2026-11-12,4,250-->
`;

  const parsed = parseNote(content, "Test.md", settings);
  assert.equal(parsed.cards.length, 2);
  assert.equal(parsed.cards[0].ankiId, 1794437661084);
  assert.equal(parsed.cards[1].ankiId, 1794437661032);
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
