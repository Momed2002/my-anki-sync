# My Anki Sync – Obsidian Plugin

**My Anki Sync** is a lightweight, zero-dependency Obsidian plugin that synchronizes flashcards written in clean Markdown syntax—as well as interactive **Image Occlusion** cards—directly from your Obsidian vault to **Anki** via **AnkiConnect** on Desktop, while supporting full card authoring, Image Occlusion editing, and live preview on **Mobile & Tablet**.

---

## Key Features

- **Clean Markdown Flashcard Syntax**: Create single-line (`::`, `:::`), multi-line (`?`, `??`), and Cloze (`==highlight==`, `{{curly}}`, `**bold**`) flashcards right inside your notes—including rich Markdown formatting, tables, blockquotes, callouts, math, and code blocks.
- **Built-in Visual Image Occlusion Editor**: Right-click any image in your note to draw rectangles and ellipses with Undo/Redo support, color-coded ID groups (with group hover highlights), optional `Header` and `Back Extra` fields, `Hide all` or `Hide one` reveal modes, touch-friendly resize handles, interactive click-to-reveal masks directly in Obsidian, and native Anki Image Occlusion sync.
- **Flexible Deck Categorization**:
  - **Manual Mode**: Define decks per note via YAML frontmatter (`deck:`), inline `deck:` directives, or hierarchical sub-tags (`#anki/Deck/Subdeck`).
  - **Automatic Folder Mode**: Automatically mirror your Obsidian folder hierarchy into Anki subdecks, with configurable stop folders, depth limits, and optional note-title subdecks.
- **Dry-Run Card Preview & Sync Diff**: Preview rendered Anki cards safely inside Obsidian before syncing—complete with sync eligibility status and **`NEW`**, **`UPDATED`**, **`UNCHANGED`**, and **`TO DELETE`** diff badges.
- **Non-Intrusive ID Tracking & Sync Safety**: Store Anki card IDs either invisibly inside the plugin database (keeping your Markdown 100% clean) or as `<!--anki:ID-->` HTML comments, with move/rename ID preservation, bulk-deletion confirmation prompts, smart tag syncing/removal, an offline sync queue, and optional automatic AnkiWeb sync.
- **Desktop Sync + Mobile / Tablet Authoring Mode**: Write flashcards, assign decks, edit Image Occlusions, and inspect card previews seamlessly on iOS/Android Mobile & Tablet (`isDesktopOnly: false`); synchronization with Anki runs on Desktop. Bilingual UI automatically adapts to German or English Obsidian settings.

---

## Installation

### Prerequisites
1. Install **[Anki](https://apps.ankiweb.net/)** on your Desktop computer (only required for syncing; Mobile/Tablet authoring & preview work standalone).
2. Inside Anki Desktop, install the **[AnkiConnect](https://ankiweb.net/shared/info/2055492159)** add-on:
   - Open Anki → **Tools** → **Add-ons** → **Get Add-ons...**
   - Enter code: `2055492159`
   - Restart Anki.

---

### Option 1: Install via BRAT (Recommended for GitHub Repos)

You can install and auto-update this plugin directly from GitHub using **[BRAT (Beta Reviewers Auto-update Tester)](https://github.com/TfTHacker/obsidian42-brat)**:

1. Open Obsidian **Settings** → **Community plugins** → **Browse** and search for **BRAT**.
2. Once found, Install and then Enable **BRAT** and open its settings.
3. Click **Add Beta plugin**.
4. Enter the repository URL.
5. Click **Add Plugin**, then enable **My Anki Sync** under **Settings → Community plugins**.

---

### Option 2: Manual Installation

1. In your Obsidian vault, navigate to the plugins folder:
   ```text
   <Your-Vault>/.obsidian/plugins/
   ```
2. Create a new folder named `my-anki-sync` (or clone this repository directly into `.obsidian/plugins/my-anki-sync`).
3. Copy the following three files into `<Your-Vault>/.obsidian/plugins/my-anki-sync/`:
   - `main.js`
   - `manifest.json`
   - `styles.css`
4. Reload Obsidian, open **Settings → Community plugins**, and enable **My Anki Sync**.

---

## Getting Started (Quick Start)

1. **Start Anki**: Make sure Anki Desktop is running in the background with AnkiConnect installed.
2. **Test the Connection**:
   - Open Obsidian **Settings → My Anki Sync**.
   - Under **5. AnkiConnect Connection**, click **Test connection**.
   - The plugin verifies the connection and automatically creates the required note types in Anki (`My-Anki Basic`, `My-Anki Reversed`, `My-Anki Cloze`, and `My-Anki Image Occlusion`). You can also click **Update templates & CSS** anytime to push updated card styles/templates to Anki.
3. **Create Your First Flashcard Note**:
   Create a Markdown note and add a detection tag (`#flashcards`, `#cards`, or `#anki`) along with your target deck and cards:
   ```markdown
   ---
   deck: Computer Science::Distributed Systems
   tags:
     - flashcards
   ---

   # Chapter 1: Architectures

   What is middleware? :: A software layer that mediates between applications and the network. #basics

   Client-Server <-> Peer-to-Peer ::: Centralized provider vs. symmetric participants

   What are the goals of distributed systems?
   ?
   - Resource sharing
   - Distribution transparency
     - Location & access transparency
   - Openness & scalability

   The CAP theorem states that a distributed data store can only simultaneously provide two out of three guarantees: ==Consistency==, ==Availability==, and ==Partition tolerance==.
   ```
4. **Preview & Sync to Anki**:
   - **Preview first**: Right-click in the editor and choose **Preview flashcards** (or run **`Active note: Preview detected flashcards & deck`**) to check rendered HTML and what will be created/updated/deleted.
   - **Sync all notes**: Click the **layers icon** (`My Anki Sync: Sync flashcards with Anki`) in the left ribbon bar or use the **clickable status bar** menu.
   - **Sync active note**: Right-click in the editor and select **Sync note with Anki**, use the status bar menu, or open the Command Palette (`Ctrl/Cmd + P`) and run **`Sync active note with Anki`**.

---

## Feature & Syntax Documentation

### 1. Deck Assignment

You can choose between **Manual** and **Automatic Folder** deck assignment in the settings (and optionally prepend a global **Deck prefix** under **Advanced Settings**):

#### A. Manual in Note (Default)
Specify the target Anki deck inside any note using one of three methods (subdecks can be separated with `::`, `/`, `->`, or `>`):

1. **YAML Frontmatter** (at the top of the note):
   ```yaml
   ---
   deck: Semester 3::Distributed Systems::Architectures
   tags:
     - flashcards
   ---
   ```
2. **Inline Text Directive** (at the top or before sections within a note to switch decks mid-note):
   ```markdown
   #flashcards
   deck: Semester 3 / Distributed Systems / Architectures
   ```
3. **Hierarchical Sub-Tag**:
   ```markdown
   #anki/Semester_3/Distributed_Systems
   ```
   *(Underscores in deck sub-tags are automatically converted to spaces: `Semester 3::Distributed Systems`.)*

> **Tip:** Right-click inside any note and select **`Set Anki deck`** (or run **`Set deck / category for active note`** in the Command Palette) to assign a deck or pick from your existing Anki decks via a modal.

#### B. Automatic from Folder Structure
When switched to **Automatically from folder structure**, the plugin derives the Anki deck path from the note's folder path:
- Example: `3. Semester/Distributed Systems/Flashcards/Chapter 1.md` → `3. Semester::Distributed Systems`
- **Stop Folders**: Folders such as `Flashcards`, `Cards`, or `Notes` can be configured to either truncate the deck path at that point or skip only that folder.
- **Maximum Folder Depth**: Limit how many folder levels are included (`0` = unlimited).
- **Append Note Title as Subdeck**: Optionally create an additional subdeck named after the Markdown file itself.

---

### 2. Question & Answer Flashcards

All separators can be customized in the settings (plus an optional **Multi-line end marker** if you prefer explicit endings instead of blank lines):

| Card Type | Default Syntax | Cards Created |
| :--- | :--- | :--- |
| **Single-Line Basic** | `Question :: Answer` | 1 card (`Front → Back`) |
| **Single-Line Reversed** | `Question ::: Answer` | 2 cards (`Front → Back` & `Back → Front`) |
| **Multi-Line Basic** | Question lines, followed by `?` on its own line, followed by Answer lines | 1 card (`Front → Back`) |
| **Multi-Line Reversed** | Question lines, followed by `??` on its own line, followed by Answer lines | 2 cards (`Front → Back` & `Back → Front`) |

> **Per-Card Inline Tags**: Append `#tags` at the end of a card (e.g., `... :: Answer #exam #topic/subtopic`) to tag only that Anki card while automatically stripping trailing tags from the rendered card text. Purely numeric tokens such as `#1` or `#2026` are ignored and never treated as tags.

---

### 3. Cloze Deletions

Each Cloze format can be toggled individually in **Settings → 3. Cloze Deletion Detection**:

- **Highlights (`==Text==`)**:
  - Simple: `The protocol uses ==TCP== on port 443.`
  - With explicit group ID & hint: `The protocol uses ==1;;TCP;;Transport protocol==.`
- **Curly Brackets (`{{Text}}`)**:
  - Simple: `The protocol uses {{TCP}}.`
  - Native Anki / numbered syntax: `The protocol uses {{c1::TCP::Transport protocol}}.`
- **Bold Text (`**Text**`)** *(optional, off by default)*:
  - Converts `**bold**` or `**1;;answer;;hint**` into Cloze deletions.

Inline code (`` `...` ``), fenced code blocks, and LaTeX math braces (such as `{{$2^{10}$}}`) are protected so delimiters inside code or formulas never create unintended Cloze cards.

---

### 4. Interactive Image Occlusion

1. Embed any image into your note (`![[diagram.png]]` or `![](diagram.png)`).
2. **Right-click directly on the image** (in Live Preview, Reading View, or Source mode) and click **`Create Image Occlusion`**—or run **`Create / edit Image Occlusion for image`** from the Command Palette.
3. In the visual editor:
   - Draw **rectangles** or **ellipses** directly over the image.
   - Move or resize shapes using the four touch-friendly corner handles.
   - Use **Undo / Redo** (`Ctrl/Cmd + Z`, `Ctrl/Cmd + Shift + Z` or `Ctrl/Cmd + Y`) and delete selected shapes (`Del` / `Backspace`) or click **`Delete all`** (deleting all shapes on an existing block cleanly reverts it back to `![[image]]`).
   - Shapes are color-coded by ID using an 8-color palette with group hover highlights. Hold **`Shift + Click`** to select multiple shapes and click **`Same ID`** to reveal them together, click **`All separate`** to number sequentially, or adjust IDs with the `- / +` stepper.
   - Switch between **`Hide all, guess one`** (`hide-all`) and **`Hide one, guess one`** (`hide-one`), and optionally expand **Header & Extra Info (optional)** to add a title or back note.
4. Click **Save** (or **Save & Sync** on Desktop).
   - Inside Obsidian, `~~~anki-occlusion` blocks render as interactive previews where clicking any box reveals its group—alongside a **`Reveal / hide all`** toggle and **`Edit`** button.
   - Upon syncing, the image and masks are uploaded to Anki using Anki's native **Image Occlusion** engine.

---

### 5. Rich Formatting, Math, Code & Media

- **Tables, Callouts, Blockquotes & Lists**: Supports Markdown tables (including escaped `\|` pipes), blockquotes (`>`), Obsidian callouts (`> [!note]`), nested ordered/unordered lists, links (`https://`, `http://`, `mailto:`, `obsidian://`), bold/italic (`**bold**`, `__bold__`, `*italic*`, `_italic_` without breaking `snake_case`), highlights (`==text==`), and strikethrough (`~~text~~`).
- **MathJax / LaTeX**: Inline `$E = mc^2$` and block `$$...$$` formulas are automatically converted to Anki's `\( ... \)` and `\[ ... \]` MathJax syntax.
- **Code Blocks**: Fenced code blocks (` ```sql ... ``` `) and inline code (`` `code` ``) are styled with language badges and adaptive dark/light mode support.
- **Cached Media Upload**: Embedded images and audio files referenced in cards are resolved from your vault and uploaded via `storeMediaFile` (unchanged media on synced cards is cached to avoid redundant uploads).
- **Heading Context & Source Link**: Optionally display the note's section heading trail (`Chapter 1 > 1.2 Basics`) above the card and an `obsidian://open?...` backlink in the card footer.

---

### 6. Card Preview, Tags & Sync Safety

- **Dry-Run Card Preview**: Opens a sanitized HTML preview of all parsed cards in the active note, showing whether the note is sync-eligible, which deck each card maps to, and whether each card is **`NEW`**, **`UPDATED`**, **`UNCHANGED`**, or **`TO DELETE`**.
- **Tag Sync & Removals**: Syncs `#tags` from YAML frontmatter, note body, and individual card lines into Anki (`/` converted to `::` hierarchy), excluding flashcard trigger/deck tags. When **Remove deleted tags in Anki** is enabled, removing a tag in Obsidian removes only plugin-synced tags in Anki while keeping custom tags you added inside Anki.
- **Bulk Deletion Safeguard**: When deleting cards removed from Obsidian (or deleted notes) meets or exceeds **Confirm bulk deletion threshold** (default: `5`), a confirmation modal lists affected notes/cards before running `deleteNotes`.
- **Move & Rename Protection**: Moving flashcards between notes or renaming notes/folders preserves Anki note IDs and review history without duplicate creation or accidental deletion.
- **Offline Queue & Status Bar Menu**: If Anki Desktop isn't running during a sync, affected notes are queued in the offline queue and accessible from the **clickable status bar** (`Anki Sync ready` / `queued`).
- **AnkiWeb Auto-Sync**: Optionally triggers Anki Desktop's built-in **AnkiWeb** sync (`sync`) automatically after a clean local sync.

---

### 7. Desktop vs. Mobile / Tablet Support

- **Desktop (Windows / macOS / Linux)**: Full authoring + live sync with Anki Desktop via AnkiConnect (ribbon icon, status bar menu, commands, startup auto-sync, AnkiWeb sync, template updates).
- **Mobile & Tablet (iOS / Android)**: Runs cleanly in **authoring & preview mode**—edit flashcard Markdown syntax, assign decks via `Set Anki deck`, create/edit Image Occlusions with touch support, and open **Preview flashcards**. All desktop AnkiConnect sync controls are hidden on mobile devices.

---

## How It Connects to Anki (AnkiConnect)

### Local Connection via AnkiConnect

On Desktop, **My Anki Sync** communicates with Anki over the local HTTP JSON-RPC API provided by the **AnkiConnect** add-on at:

```text
http://127.0.0.1:8765
```

You can also customize the host/port and optionally configure an **AnkiConnect API Key** under **Settings → AnkiConnect Connection / Advanced Settings** (requests enforce a 15-second timeout).

When you trigger a sync:
1. The plugin sends a `version` request to your configured AnkiConnect endpoint to verify Anki is running.
2. It checks `modelNames` and automatically creates the four custom note types (`My-Anki Basic`, `My-Anki Reversed`, `My-Anki Cloze`, `My-Anki Image Occlusion`) if they do not exist yet (and supports manual template/CSS updates via **Update templates & CSS**).
3. It parses eligible vault notes, uploads any uncached media files (`storeMediaFile`), ensures target decks exist (`createDeck`), and compares card hashes and tags against stored state:
   - **New cards** are created via `addNote`.
   - **Modified cards** are updated in-place via `updateNoteFields`, moved via `changeDeck` if their deck changed, and updated with `addTags`/`removeTags`—preserving your Anki review history.
   - **Deleted cards** (if enabled, after optional bulk-deletion confirmation) are removed via `deleteNotes`.
   - **AnkiWeb sync** (optional) triggers AnkiConnect's `sync` action once all changes succeed.

---

## Development & Building from Source

The source code is modularly organized in `src/` and bundled into `main.js` using a zero-dependency Node.js bundler (`build.mjs`).

```bash
# Bundle src/*.js into main.js
npm run build

# Run the automated test suite (Node.js test runner)
npm test
```

### Project Structure

```text
my-anki-sync/
├── src/
│   ├── settings.js       # Default plugin configuration
│   ├── deckResolver.js   # Manual (YAML, inline, sub-tag) & folder deck resolution
│   ├── parser.js         # Flashcard, Cloze, per-card tag, Image Occlusion & comment parser
│   ├── formatter.js      # Markdown/Tables/Callouts/LaTeX/Code/Media -> Anki HTML converter
│   ├── ankiConnect.js    # AnkiConnect JSON-RPC client, dry-run diff & sync engine
│   └── plugin.js         # Obsidian plugin lifecycle, modals, IO editor, preview & bilingual UI
├── tests/
│   └── plugin.test.js    # Automated unit & integration tests
├── build.mjs             # Zero-dependency bundler -> main.js
├── main.js               # Compiled plugin bundle for Obsidian
├── styles.css            # Plugin, Preview Modal & Image Occlusion editor styles
├── manifest.json         # Obsidian plugin manifest (isDesktopOnly: false)
├── versions.json         # Obsidian / BRAT version compatibility map
└── package.json          # Build & test scripts
```
