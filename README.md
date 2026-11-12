# My Anki Sync – Obsidian Plugin

**My Anki Sync** is a lightweight, zero-dependency Obsidian plugin that synchronizes flashcards written in clean Markdown syntax—as well as interactive **Image Occlusion** cards—directly from your Obsidian vault to **Anki** via **AnkiConnect**.

---

## Key Features

- **Clean Markdown Flashcard Syntax**: Create single-line (`::`, `:::`), multi-line (`?`, `??`), and Cloze (`==highlight==`, `{{curly}}`, `**bold**`) flashcards right inside your notes.
- **Built-in Visual Image Occlusion Editor**: Right-click any image in your note to draw rectangles and ellipses, group shapes by ID, preview interactive click-to-reveal masks directly inside Obsidian, and sync them as native Anki Image Occlusion cards.
- **Flexible Deck Categorization**:
  - **Manual Mode**: Define decks per note via YAML frontmatter (`deck:`), an inline `deck:` line, or hierarchical sub-tags (`#anki/Folder/Subdeck`).
  - **Automatic Folder Mode**: Automatically mirror your Obsidian folder hierarchy into Anki subdecks, with configurable stop folders and depth limits.
- **Non-Intrusive Card ID Tracking**: Store Anki card IDs either invisibly inside the plugin database (keeping your Markdown 100% clean) or as `<!--anki:ID-->` HTML comments.

---

## Installation

### Prerequisites
1. Install **[Anki](https://apps.ankiweb.net/)** on your computer.
2. Inside Anki, install the **[AnkiConnect](https://ankiweb.net/shared/info/2055492159)** add-on:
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

1. **Start Anki**: Make sure Anki is running in the background with AnkiConnect installed.
2. **Test the Connection**:
   - Open Obsidian **Settings → My Anki Sync**.
   - Under **5. AnkiConnect Connection**, click **Test connection**.
   - The plugin will verify the connection and automatically create the required note types in Anki (`My-Anki Basic`, `My-Anki Reversed`, `My-Anki Cloze`, and `My-Anki Image Occlusion`).
3. **Create Your First Flashcard Note**:
   Create a Markdown note and add a detection tag (`#flashcards`, `#cards`, or `#anki`) along with your target deck and cards:
   ```markdown
   ---
   deck: Computer Science::Distributed Systems
   tags:
     - flashcards
   ---

   # Chapter 1: Architectures

   What is middleware? :: A software layer that mediates between applications and the network.

   Client-Server <-> Peer-to-Peer ::: Centralized provider vs. symmetric participants

   What are the goals of distributed systems?
   ?
   - Resource sharing
   - Distribution transparency
   - Openness & scalability

   The CAP theorem states that a distributed data store can only simultaneously provide two out of three guarantees: ==Consistency==, ==Availability==, and ==Partition tolerance==.
   ```
4. **Sync to Anki**:
   - Click the **layers icon** (`My Anki Sync: Sync flashcards with Anki`) in the left ribbon bar to sync all notes in your vault, **or**
   - Open the Command Palette (`Ctrl/Cmd + P`) and run **`My Anki Sync: Sync active note with Anki`**.

---

## Feature & Syntax Documentation

### 1. Deck Assignment

You can choose between **Manual** and **Automatic Folder** deck assignment in the settings:

#### A. Manual in Note (Default)
Specify the target Anki deck inside any note using one of three methods (subdecks can be separated with `::`, `/`, or `->`):

1. **YAML Frontmatter** (at the top of the note):
   ```yaml
   ---
   deck: Semester 3::Distributed Systems::Architectures
   tags:
     - flashcards
   ---
   ```
2. **Inline Text Directive** (anywhere in the note):
   ```markdown
   #flashcards
   deck: Semester 3 / Distributed Systems / Architectures
   ```
3. **Hierarchical Sub-Tag**:
   ```markdown
   #anki/Semester_3/Distributed_Systems
   ```
   *(Underscores in deck sub-tags are automatically converted to spaces: `Semester 3::Distributed Systems`.)*

> **Tip:** You can also right-click inside any note and select **`My Anki: Set deck / category for note`** to pick from your existing Anki decks via a dropdown modal.

#### B. Automatic from Folder Structure
When switched to **Automatically from folder structure**, the plugin derives the Anki deck path from the note's folder path:
- Example: `3. Semester/Distributed Systems/Flashcards/Chapter 1.md` → `3. Semester::Distributed Systems`
- **Stop Folders**: Folders such as `Flashcards`, `Cards`, or `Notes` can be configured to either truncate the deck path at that point or be skipped.
- **Maximum Folder Depth**: Limit how many folder levels are included (`0` = unlimited).
- **Append Note Title as Subdeck**: Optionally create a subdeck named after the Markdown file itself.

---

### 2. Question & Answer Flashcards

All separators can be customized in the plugin settings:

| Card Type | Default Syntax | Cards Created |
| :--- | :--- | :--- |
| **Single-Line Basic** | `Question :: Answer` | 1 card (`Front → Back`) |
| **Single-Line Reversed** | `Question ::: Answer` | 2 cards (`Front → Back` & `Back → Front`) |
| **Multi-Line Basic** | Question lines, followed by `?` on its own line, followed by Answer lines | 1 card (`Front → Back`) |
| **Multi-Line Reversed** | Question lines, followed by `??` on its own line, followed by Answer lines | 2 cards (`Front → Back` & `Back → Front`) |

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

---

### 4. Interactive Image Occlusion

1. Embed any image into your note (`![[diagram.png]]` or `![](diagram.png)`).
2. **Right-click directly on the image** (in Live Preview, Reading View, or Source mode) and click **`🎯 Convert to / edit Image Occlusion card`**.
3. In the visual editor:
   - Draw **rectangles** or **ellipses** over the labels you want to hide.
   - Move or resize shapes using the corner handles.
   - Hold **`Shift + Click`** to select multiple shapes and click **`Same ID`** to group them onto the same Anki card, or **`All separate`** to give each shape its own card number.
4. Click **Save**.
   - Inside Obsidian, the block renders as an interactive preview where you can click individual masks to reveal them or click **Edit** anytime.
   - Upon syncing, the image and masks are uploaded to Anki using Anki's native **Image Occlusion** engine.

---

### 5. Rich Formatting, Math, Code & Media

- **MathJax / LaTeX**: Inline `$E = mc^2$` and block `$$...$$` formulas are automatically converted to Anki's `\( ... \)` and `\[ ... \]` MathJax syntax.
- **Code Blocks**: Fenced code blocks (` ```sql ... ``` `) and inline code (`` `code` ``) are styled with syntax badges and dark/light mode support.
- **Media Upload**: Embedded images and audio files referenced in cards are automatically read from your vault and uploaded to Anki's media collection via `storeMediaFile`.
- **Heading Context & Source Link**: Optionally display the note's section heading trail (`Chapter 1 > 1.2 Basics`) at the top of the card and an `obsidian://open?...` backlink in the card footer.

---

## How It Connects to Anki (AnkiConnect)

### Local Connection via AnkiConnect

By default, **My Anki Sync** communicates with Anki over a local HTTP JSON-RPC API provided by the **AnkiConnect** add-on at:

```text
http://127.0.0.1:8765
```

When you trigger a sync:
1. The plugin sends a `version` request to `http://127.0.0.1:8765` to verify Anki is running.
2. It checks `modelNames` and automatically creates the four custom note types (`My-Anki Basic`, `My-Anki Reversed`, `My-Anki Cloze`, `My-Anki Image Occlusion`) if they do not exist yet.
3. It parses your eligible vault notes, uploads any referenced media files (`storeMediaFile`), and computes a content hash for each card:
   - **New cards** are created via `addNote` (and target decks are created via `createDeck`).
   - **Modified cards** are updated in-place via `updateNoteFields` and moved via `changeDeck` if their deck changed—preserving your Anki review history.
   - **Deleted cards** (if enabled) are removed via `deleteNotes`.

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
│   ├── parser.js         # Flashcard, Cloze, Image Occlusion & SR comment parser
│   ├── formatter.js      # Markdown/LaTeX/Code/Media -> Anki HTML converter
│   ├── ankiConnect.js    # AnkiConnect JSON-RPC client & diff synchronization engine
│   └── plugin.js         # Obsidian plugin lifecycle, modals, editor & bilingual UI
├── tests/
│   └── plugin.test.js    # Automated unit & integration tests
├── build.mjs             # Zero-dependency bundler -> main.js
├── main.js               # Compiled plugin bundle for Obsidian
├── styles.css            # Plugin & Image Occlusion editor styles
├── manifest.json         # Obsidian plugin manifest
├── versions.json         # Obsidian / BRAT version compatibility map
└── package.json          # Build & test scripts
```
