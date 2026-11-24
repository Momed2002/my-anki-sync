/**
 * Default Settings for My Anki Sync Plugin
 */

const DEFAULT_SETTINGS = {
  // AnkiConnect Connection (Desktop only; Mobile/Tablet runs in authoring & preview mode)
  ankiConnectUrl: "http://127.0.0.1:8765",
  ankiConnectApiKey: "",

  enableOfflineQueue: true,
  autoSyncOnStartup: false,
  autoSyncAnkiWeb: false,
  pendingOfflineNotes: [],

  // Note Type Names in Anki
  basicModelName: "My-Anki Basic",
  reversedModelName: "My-Anki Reversed",
  clozeModelName: "My-Anki Cloze",
  occlusionModelName: "My-Anki Image Occlusion",
  defaultOcclusionMode: "hide-all", // "hide-all" (oi=1) | "hide-one" (oi=0)

  deleteOrphanedCards: true,
  massDeleteConfirmThreshold: 5,
  uploadMedia: true,

  // Deck Categorization Mode
  // "manual" = user defines deck via YAML (`deck:`), inline `deck: ...`, or subtags (`#anki/Deck/Subdeck`)
  // "folder" = automatic deck from folder structure
  deckMode: "manual",
  defaultDeck: "Standard",
  deckPrefix: "",
  convertTagUnderscoresToSpaces: true,

  // Folder mode options (only used when deckMode === "folder")
  stopFolderNames: [
    "Flashcards",
    "Karteikarten",
    "Cards",
    "Notizen",
    "Übungsnotizen",
    "Mikro-Übungen Notizen",
    "Klausurvorbereitung"
  ],
  folderStopMode: "stop",
  maxFolderDepth: 0,
  useNoteTitleAsSubdeck: false,

  // Note Scanning Scope
  scanMode: "tags",
  flashcardTags: ["#flashcards", "#cards", "#anki"],
  ignoredFolders: [".obsidian", ".grimoire", "Templates", "Attachements", "Attachments"],
  ignoredTags: ["#ignore-cards", "#no-anki"],

  // Customizable Spaced Repetition Syntax
  singleLineSeparator: "::",
  singleLineReversedSeparator: ":::",
  multilineSeparator: "?",
  multilineReversedSeparator: "??",
  multilineEndMarker: "",

  // Cloze Settings
  convertHighlightsToClozes: true,
  convertBoldTextToClozes: false,
  convertCurlyBracketsToClozes: true,
  clozePatterns: [
    "==[123;;]answer[;;hint]==",
    "**[123;;]answer[;;hint]**",
    "{{[123;;]answer[;;hint]}}"
  ],

  // Card ID Storage & Context
  idStorageMode: "internal",
  commentOnSameLine: false,
  includeHeadingContext: true,
  contextSeparator: " > ",
  includeObsidianLink: false,
  defaultAnkiTags: ["obsidian"],
  syncNoteTagsToAnki: true,
  syncTagRemovals: true,

  // Internal state persisted in data.json
  internalCardState: {}
};

module.exports = {
  DEFAULT_SETTINGS
};
