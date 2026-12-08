/**
 * Obsidian Plugin Entry Point, Visual Image Occlusion Editor, Mobile/Homeserver Sync & Settings UI
 */

const obsidian = require("obsidian");
const { DEFAULT_SETTINGS } = require("./settings");
const { resolveDeckName, normalizeDeckString } = require("./deckResolver");
const {
  parseNote,
  parseMetadata,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  computeBlockLines,
  stripInlineCodeSpans,
  extractCommentIdsFromContent,
  safeDecodeURIComponent,
  INLINE_DECK_DIRECTIVE_REGEX
} = require("./parser");
const { SAFE_DATA_IMAGE_URI_REGEX } = require("./formatter");
const {
  AnkiConnectClient,
  sanitizeUrlForDisplay,
  buildAnkiNotePayload,
  syncNoteWithAnki,
  cleanupDeletedNoteState,
  filterDeferredDeletions,
  previewNoteSyncDiff
} = require("./ankiConnect");

const IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?)$/i;
const IMAGE_EXT_NAME_REGEX = /^(png|jpe?g|gif|webp|svg|bmp|ico|avif|tiff?)$/i;

const OCCLUSION_PALETTE = [
  "rgba(255, 235, 162, 0.90)",
  "rgba(255, 208, 166, 0.90)",
  "rgba(255, 184, 184, 0.90)",
  "rgba(216, 194, 255, 0.90)",
  "rgba(184, 225, 255, 0.90)",
  "rgba(184, 242, 208, 0.90)",
  "rgba(245, 198, 236, 0.90)",
  "rgba(214, 232, 168, 0.90)"
];

function getOcclusionColor(clozeNum) {
  const idx = Math.max(0, Math.floor(Number(clozeNum) || 1) - 1) % OCCLUSION_PALETTE.length;
  return OCCLUSION_PALETTE[idx];
}

/**
 * Quote YAML deck strings when they contain characters that could break unquoted YAML syntax.
 */
function formatYamlDeckValue(val) {
  const s = String(val || "").trim();
  if (
    !s ||
    /^(?:true|false|null|yes|no|on|off|~)$/i.test(s) ||
    /:\s/.test(s) ||
    s.endsWith(":") ||
    s.includes("#") ||
    s.includes('"') ||
    s.includes("'") ||
    /^[\[\]{}&*!|>%@`?,\-]/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

/**
 * Detect whether Obsidian's UI language is set to German ("de").
 * Returns true for German ("de"), false for any other language (defaults to English).
 */
function isGermanLocale() {
  try {
    let lang = "";
    if (typeof obsidian.getLanguage === "function") {
      lang = obsidian.getLanguage() || "";
    }
    if (!lang && typeof window !== "undefined" && window.localStorage) {
      lang = window.localStorage.getItem("language") || "";
    }
    if (!lang && obsidian.moment && typeof obsidian.moment.locale === "function") {
      lang = obsidian.moment.locale() || "";
    }
    return /^de\b/i.test(String(lang).trim());
  } catch (_) {
    return false;
  }
}

/**
 * Return `de` string when Obsidian is set to German, otherwise `en` string.
 */
function t(de, en) {
  return isGermanLocale() ? de : en;
}

/**
 * Convert an ArrayBuffer to a Base64 string reliably in both Obsidian Desktop and Mobile.
 */
function encodeArrayBufferToBase64(arrayBuffer) {
  if (typeof obsidian.arrayBufferToBase64 === "function") {
    return obsidian.arrayBufferToBase64(arrayBuffer);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(arrayBuffer).toString("base64");
  }
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Scan a markdown note's text for all embedded images (`![[...]]` and `![](...)`)
 * as well as existing `~~~anki-occlusion` blocks.
 */
function findImagesAndOcclusionsInNote(content) {
  const lines = String(content || "").replace(/\r\n/g, "\n").split("\n");
  const metadata = parseMetadata(lines);
  const startLineIdx = metadata.frontmatterEndLine >= 0 ? metadata.frontmatterEndLine + 1 : 0;
  const { lineInBlock, occlusionBlocks } = computeBlockLines(lines, startLineIdx);
  const items = [];

  for (const ob of occlusionBlocks) {
    const parsed = parseOcclusionBlock(ob.body);
    if (parsed && parsed.imageRef) {
      items.push({
        kind: "occlusion-block",
        imageRef: parsed.imageRef,
        startLine: ob.startLine,
        endLine: ob.endLine,
        occlusionData: parsed
      });
    }
  }

  for (let i = startLineIdx; i < lines.length; i++) {
    if (lineInBlock[i]) continue;
    const scanLine = stripInlineCodeSpans(lines[i]);

    const wikiRegex = /!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    let wm;
    while ((wm = wikiRegex.exec(scanLine)) !== null) {
      const ref = wm[1].trim().replace(/\\/g, "/").split("#")[0].split("?")[0].trim();
      if (IMAGE_EXT_REGEX.test(ref)) {
        items.push({
          kind: "image-line",
          imageRef: ref,
          startLine: i,
          endLine: i,
          matchStart: wm.index,
          matchEnd: wm.index + wm[0].length,
          occlusionData: null
        });
      }
    }

    const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
    let mm;
    while ((mm = mdRegex.exec(scanLine)) !== null) {
      const rawRef = mm[1].trim().replace(/^<|>$/g, "");
      if (/^[a-z][a-z0-9+.-]*:/i.test(rawRef) && !/^[a-zA-Z]:[\\/]/.test(rawRef)) {
        continue;
      }
      const ref = safeDecodeURIComponent(rawRef)
        .replace(/\\/g, "/")
        .split("#")[0]
        .split("?")[0]
        .trim();
      if (IMAGE_EXT_REGEX.test(ref)) {
        items.push({
          kind: "image-line",
          imageRef: ref,
          startLine: i,
          endLine: i,
          matchStart: mm.index,
          matchEnd: mm.index + mm[0].length,
          occlusionData: null
        });
      }
    }
  }

  items.sort(
    (a, b) => a.startLine - b.startLine || (a.matchStart ?? 0) - (b.matchStart ?? 0)
  );

  return items;
}

/**
 * Visual Interactive Image Occlusion Editor Modal
 * - Draw rectangles or ellipses directly on the image
 * - Select single or multiple shapes (Shift+Click)
 * - Move and resize shapes via 4 corner handles
 * - Assign identical IDs (grouping) so Anki opens them simultaneously, or unique IDs
 */
class ImageOcclusionModal extends obsidian.Modal {
  /**
   * @param {obsidian.App} app
   * @param {MyAnkiSyncPlugin} plugin
   * @param {obsidian.TFile} file
   * @param {object} targetItem Specific item from findImagesAndOcclusionsInNote
   */
  constructor(app, plugin, file, targetItem) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.currentItem = targetItem;
    this.imageRef = targetItem.imageRef;
    this.header = targetItem.occlusionData?.header || "";
    this.extra = targetItem.occlusionData?.extra || "";
    this.mode =
      targetItem.occlusionData?.mode ||
      this.plugin.settings.defaultOcclusionMode ||
      "hide-all";
    this.rects = targetItem.occlusionData?.rects
      ? targetItem.occlusionData.rects.map((r) => ({
          shape: r.shape === "ellipse" ? "ellipse" : "rect",
          clozeNum: r.clozeNum || 1,
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height
        }))
      : [];

    this.activeTool = "rect"; // "rect" | "ellipse"
    this.selectedIndices = new Set();
    this.shapeEls = [];
    this.undoStack = [];
    this.redoStack = [];
    this.keyDownHandler = null;
    this.activeDragCleanup = null;
    this.isSaving = false;
    this.saveBtn = null;
    this.saveAndSyncBtn = null;
    this.commitPendingIdInput = null;
  }

  onOpen() {
    this.modalEl.addClass("my-anki-io-modal");
    this.renderEditor();

    // Keyboard shortcuts: Undo/Redo & Delete/Backspace
    this.keyDownHandler = (ev) => {
      if (this.activeDragCleanup) return;
      if (
        ev.target &&
        (ev.target.tagName === "INPUT" ||
          ev.target.tagName === "TEXTAREA" ||
          ev.target.tagName === "SELECT")
      ) {
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        ev.preventDefault();
        if (ev.shiftKey) {
          this.redo();
        } else {
          this.undo();
        }
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "y") {
        ev.preventDefault();
        this.redo();
        return;
      }
      if (ev.key === "Delete" || ev.key === "Backspace") {
        if (this.selectedIndices.size > 0) {
          ev.preventDefault();
          this.deleteSelectedShapes();
        }
      }
    };
    window.addEventListener("keydown", this.keyDownHandler);
  }

  onClose() {
    if (this.keyDownHandler) {
      window.removeEventListener("keydown", this.keyDownHandler);
      this.keyDownHandler = null;
    }
    if (this.activeDragCleanup) {
      this.activeDragCleanup();
      this.activeDragCleanup = null;
    }
    this.commitPendingIdInput = null;
    this.saveBtn = null;
    this.saveAndSyncBtn = null;
    this.contentEl.empty();
  }

  pushUndoSnapshot(snapshot = null) {
    const snap = snapshot || this.rects.map((r) => ({ ...r }));
    this.undoStack.push(snap);
    if (this.undoStack.length > 50) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo() {
    if (this.undoStack.length === 0) return;
    this.redoStack.push(this.rects.map((r) => ({ ...r })));
    this.rects = this.undoStack.pop();
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  redo() {
    if (this.redoStack.length === 0) return;
    this.undoStack.push(this.rects.map((r) => ({ ...r })));
    this.rects = this.redoStack.pop();
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  deleteSelectedShapes() {
    if (this.selectedIndices.size === 0) return;
    this.pushUndoSnapshot();
    this.rects = this.rects.filter((_, idx) => !this.selectedIndices.has(idx));
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  deleteAllShapes() {
    if (this.rects.length === 0) return;
    this.pushUndoSnapshot();
    this.rects = [];
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  renderEditor() {
    const { contentEl } = this;
    contentEl.empty();

    // Resolve image in vault before rendering interactive controls
    const imgTargetFile = this.plugin.findVaultMediaFile(
      this.imageRef,
      this.file.path
    );
    if (!imgTargetFile) {
      contentEl.createEl("p", {
        text: t(
          `Bild "${this.imageRef}" wurde im Vault nicht gefunden.`,
          `Image "${this.imageRef}" was not found in the vault.`
        ),
        cls: "my-anki-preview-box"
      });
      const footer = contentEl.createDiv({ cls: "my-anki-io-footer" });
      footer.createDiv();
      const closeBtn = footer.createEl("button", { text: t("Schließen", "Close") });
      closeBtn.addEventListener("click", () => this.close());
      return;
    }

    // Top Editor Bar (Anki-style icon toolbar + "Aufdecken" group box)
    const topbar = contentEl.createDiv({ cls: "my-anki-io-topbar" });

    // Left: Icon-only shape, undo/redo & delete tools
    const leftTools = topbar.createDiv({ cls: "my-anki-io-tools-left" });

    const rectBtn = leftTools.createEl("button", {
      cls: `my-anki-io-iconbtn${this.activeTool === "rect" ? " is-active" : ""}`,
      attr: {
        "aria-label": t("Rechteck", "Rectangle"),
        title: t("Rechteck zeichnen", "Draw rectangle")
      }
    });
    obsidian.setIcon(rectBtn, "square");

    const ellipseBtn = leftTools.createEl("button", {
      cls: `my-anki-io-iconbtn${this.activeTool === "ellipse" ? " is-active" : ""}`,
      attr: {
        "aria-label": t("Ellipse", "Ellipse"),
        title: t("Ellipse zeichnen", "Draw ellipse")
      }
    });
    obsidian.setIcon(ellipseBtn, "circle");

    leftTools.createDiv({ cls: "my-anki-io-divider" });

    const undoBtn = leftTools.createEl("button", {
      cls: "my-anki-io-iconbtn",
      attr: {
        "aria-label": t("Rückgängig", "Undo"),
        title: t("Rückgängig (Strg+Z)", "Undo (Ctrl/Cmd+Z)")
      }
    });
    obsidian.setIcon(undoBtn, "undo-2");

    const redoBtn = leftTools.createEl("button", {
      cls: "my-anki-io-iconbtn",
      attr: {
        "aria-label": t("Wiederholen", "Redo"),
        title: t("Wiederholen (Strg+Shift+Z)", "Redo (Ctrl/Cmd+Shift+Z)")
      }
    });
    obsidian.setIcon(redoBtn, "redo-2");

    leftTools.createDiv({ cls: "my-anki-io-divider" });

    const delSelectedBtn = leftTools.createEl("button", {
      cls: "my-anki-io-iconbtn",
      attr: {
        "aria-label": t("Löschen", "Delete"),
        title: t("Auswahl löschen (Entf)", "Delete selected (Del)")
      }
    });
    obsidian.setIcon(delSelectedBtn, "trash-2");

    const delAllBtn = leftTools.createEl("button", {
      cls: "my-anki-io-btn-sm my-anki-io-btn-danger",
      text: t("Alle löschen", "Delete all"),
      attr: { title: t("Alle Formen löschen", "Delete all shapes") }
    });

    const updateToolButtons = () => {
      rectBtn.toggleClass("is-active", this.activeTool === "rect");
      ellipseBtn.toggleClass("is-active", this.activeTool === "ellipse");
    };

    rectBtn.addEventListener("click", () => {
      this.activeTool = "rect";
      updateToolButtons();
    });
    ellipseBtn.addEventListener("click", () => {
      this.activeTool = "ellipse";
      updateToolButtons();
    });
    undoBtn.addEventListener("click", () => this.undo());
    redoBtn.addEventListener("click", () => this.redo());

    // Right: Compact "Aufdecken" Box (Gleiche ID, Alle einzeln, ID Stepper, Mode)
    const revealBox = topbar.createDiv({ cls: "my-anki-io-groupbox" });
    revealBox.createSpan({
      cls: "my-anki-io-groupbox-title",
      text: t("Aufdecken", "Reveal")
    });

    const groupSameIdBtn = revealBox.createEl("button", {
      cls: "my-anki-io-btn-sm",
      text: t("Gleiche ID", "Same ID")
    });

    const renumberBtn = revealBox.createEl("button", {
      cls: "my-anki-io-btn-sm",
      text: t("Alle einzeln", "All separate")
    });

    const idStepper = revealBox.createDiv({ cls: "my-anki-io-id-stepper" });
    const minusIdBtn = idStepper.createEl("button", { text: "−" });
    const idInput = idStepper.createEl("input", {
      type: "number",
      attr: {
        min: "1",
        max: "999",
        title: t("ID der ausgewählten Form", "ID of selected shape")
      }
    });
    const plusIdBtn = idStepper.createEl("button", { text: "+" });

    const modeSelect = revealBox.createEl("select", {
      cls: "dropdown my-anki-io-mode-select",
      attr: { title: t("Verdeckungsmodus", "Occlusion mode") }
    });
    modeSelect.createEl("option", {
      value: "hide-all",
      text: t("Alle verdecken", "Hide all, guess one")
    });
    modeSelect.createEl("option", {
      value: "hide-one",
      text: t("Nur aktive verdecken", "Hide one, guess one")
    });
    modeSelect.value = this.mode === "hide-one" ? "hide-one" : "hide-all";
    modeSelect.addEventListener("change", () => {
      this.mode = modeSelect.value === "hide-one" ? "hide-one" : "hide-all";
    });

    // Collapsible Header & Extra Metadata Panel
    const metaDetails = contentEl.createEl("details", { cls: "my-anki-io-meta-details" });
    if (this.header || this.extra) {
      metaDetails.setAttribute("open", "");
    }
    metaDetails.createEl("summary", {
      text: t("Titel & Zusatzinfo (optional)", "Header & Extra Info (optional)")
    });
    const metaGrid = metaDetails.createDiv({ cls: "my-anki-io-meta-grid" });

    const headerField = metaGrid.createDiv({ cls: "my-anki-io-meta-field" });
    headerField.createEl("label", { text: t("Titel / Frage", "Header / Title") });
    const headerInput = headerField.createEl("input", {
      type: "text",
      attr: {
        placeholder: t("z. B. Architektur-Komponenten", "e.g. Architecture components")
      }
    });
    headerInput.value = this.header;
    headerInput.addEventListener("input", () => {
      this.header = headerInput.value;
    });

    const extraField = metaGrid.createDiv({ cls: "my-anki-io-meta-field" });
    extraField.createEl("label", { text: t("Zusatzinfo / Rückseite", "Back Extra / Note") });
    const extraInput = extraField.createEl("input", {
      type: "text",
      attr: {
        placeholder: t("Wird auf der Rückseite angezeigt", "Shown on the back of the card")
      }
    });
    extraInput.value = this.extra;
    extraInput.addEventListener("input", () => {
      this.extra = extraInput.value;
    });

    const imgSrc = this.app.vault.getResourcePath(imgTargetFile);

    // Stage & Interactive Canvas Overlay
    const stage = contentEl.createDiv({ cls: "my-anki-io-stage" });
    const canvasWrap = stage.createDiv({ cls: "my-anki-io-canvas-wrap" });
    const imgEl = canvasWrap.createEl("img", {
      attr: { src: imgSrc, draggable: "false" }
    });
    const overlayLayer = canvasWrap.createDiv({ cls: "my-anki-io-overlay" });

    // Clicking on the dark stage background outside the image deselects all shapes
    stage.addEventListener("pointerdown", (ev) => {
      if (ev.target === stage || ev.target === canvasWrap) {
        if (this.selectedIndices.size > 0) {
          this.selectedIndices.clear();
          this.refreshUI();
        }
      }
    });

    const registerWindowDrag = (onMove, onUpCustom, pointerId = null) => {
      if (this.activeDragCleanup) {
        this.activeDragCleanup();
      }
      const onMoveWrapper = (moveEv) => {
        if (pointerId !== null && moveEv.pointerId !== pointerId) return;
        onMove(moveEv);
      };
      const cleanup = () => {
        window.removeEventListener("pointermove", onMoveWrapper);
        window.removeEventListener("pointerup", onUpWrapper);
        window.removeEventListener("pointercancel", onUpWrapper);
        this.activeDragCleanup = null;
      };
      const onUpWrapper = (upEv) => {
        if (pointerId !== null && upEv.pointerId !== pointerId) return;
        cleanup();
        if (onUpCustom) onUpCustom(upEv);
      };
      this.activeDragCleanup = cleanup;
      window.addEventListener("pointermove", onMoveWrapper);
      window.addEventListener("pointerup", onUpWrapper);
      window.addEventListener("pointercancel", onUpWrapper);
    };

    const updateToolbarState = () => {
      delAllBtn.disabled = this.rects.length === 0;
      undoBtn.disabled = this.undoStack.length === 0;
      redoBtn.disabled = this.redoStack.length === 0;
      const selArr = Array.from(this.selectedIndices);
      if (selArr.length > 0 && this.rects[selArr[0]]) {
        idInput.disabled = false;
        minusIdBtn.disabled = false;
        plusIdBtn.disabled = false;
        delSelectedBtn.disabled = false;
        idInput.value = String(this.rects[selArr[0]].clozeNum);
      } else {
        idInput.disabled = true;
        minusIdBtn.disabled = true;
        plusIdBtn.disabled = true;
        delSelectedBtn.disabled = true;
        idInput.value = "";
      }
    };

    const setSelectedClozeNum = (newNum) => {
      if (this.selectedIndices.size === 0) return;
      const clamped = Math.max(1, Math.min(999, Math.floor(Number(newNum) || 1)));
      const willChange = Array.from(this.selectedIndices).some(
        (idx) => this.rects[idx] && this.rects[idx].clozeNum !== clamped
      );
      if (!willChange) {
        updateToolbarState();
        return;
      }
      this.pushUndoSnapshot();
      for (const idx of this.selectedIndices) {
        if (this.rects[idx]) {
          this.rects[idx].clozeNum = clamped;
        }
      }
      this.refreshUI();
    };

    minusIdBtn.addEventListener("click", () => {
      const selArr = Array.from(this.selectedIndices);
      if (selArr.length > 0 && this.rects[selArr[0]]) {
        setSelectedClozeNum(this.rects[selArr[0]].clozeNum - 1);
      }
    });

    plusIdBtn.addEventListener("click", () => {
      const selArr = Array.from(this.selectedIndices);
      if (selArr.length > 0 && this.rects[selArr[0]]) {
        setSelectedClozeNum(this.rects[selArr[0]].clozeNum + 1);
      }
    });

    this.commitPendingIdInput = () => {
      if (!idInput.disabled) {
        setSelectedClozeNum(parseInt(idInput.value, 10));
      }
    };

    idInput.addEventListener("change", () => {
      setSelectedClozeNum(parseInt(idInput.value, 10));
    });
    idInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        setSelectedClozeNum(parseInt(idInput.value, 10));
        idInput.blur();
      }
    });

    groupSameIdBtn.addEventListener("click", () => {
      const selArr = Array.from(this.selectedIndices).sort((a, b) => a - b);
      if (selArr.length < 2) {
        new obsidian.Notice(
          t(
            "Mit Shift + Klick mehrere Formen markieren.",
            "Hold Shift + Click to select multiple shapes."
          )
        );
        return;
      }
      const targetId = this.rects[selArr[0]].clozeNum;
      const willChange = selArr.some(
        (idx) => this.rects[idx] && this.rects[idx].clozeNum !== targetId
      );
      if (!willChange) return;
      this.pushUndoSnapshot();
      for (const idx of selArr) {
        if (this.rects[idx]) {
          this.rects[idx].clozeNum = targetId;
        }
      }
      this.refreshUI();
    });

    renumberBtn.addEventListener("click", () => {
      if (this.rects.length === 0) return;
      this.pushUndoSnapshot();
      this.rects.forEach((r, i) => {
        r.clozeNum = i + 1;
      });
      this.refreshUI();
    });

    delSelectedBtn.addEventListener("click", () => {
      this.deleteSelectedShapes();
    });

    delAllBtn.addEventListener("click", () => {
      this.deleteAllShapes();
    });

    // Render all shapes onto overlayLayer (grouped color palette + prominent ID number)
    const applyRectStyle = (el, r) => {
      if (!el || !r) return;
      el.style.left = `${(r.left * 100).toFixed(2)}%`;
      el.style.top = `${(r.top * 100).toFixed(2)}%`;
      el.style.width = `${(r.width * 100).toFixed(2)}%`;
      el.style.height = `${(r.height * 100).toFixed(2)}%`;
    };

    const setGroupHighlight = (clozeNum, active) => {
      for (let i = 0; i < this.shapeEls.length; i++) {
        const el = this.shapeEls[i];
        const rect = this.rects[i];
        if (el && rect && rect.clozeNum === clozeNum) {
          el.toggleClass("is-group-highlighted", active);
        }
      }
    };

    const updateSelectionClasses = () => {
      for (let i = 0; i < this.shapeEls.length; i++) {
        const el = this.shapeEls[i];
        if (el) {
          el.toggleClass("is-selected", this.selectedIndices.has(i));
        }
      }
      updateToolbarState();
    };

    const renderShapes = () => {
      overlayLayer.empty();
      this.shapeEls = [];

      this.rects.forEach((r, idx) => {
        const isSelected = this.selectedIndices.has(idx);
        const shapeCls = [
          "my-anki-io-shape",
          r.shape === "ellipse" ? "is-ellipse" : "is-rect",
          isSelected ? "is-selected" : ""
        ]
          .filter(Boolean)
          .join(" ");

        const box = overlayLayer.createDiv({ cls: shapeCls });
        this.shapeEls[idx] = box;
        box.style.backgroundColor = getOcclusionColor(r.clozeNum);
        applyRectStyle(box, r);

        box.createSpan({
          cls: "my-anki-io-shape-label",
          text: String(r.clozeNum)
        });

        box.addEventListener("mouseenter", () => setGroupHighlight(r.clozeNum, true));
        box.addEventListener("mouseleave", () => setGroupHighlight(r.clozeNum, false));

        // 4 Resize Handles (nw, ne, sw, se)
        const handles = ["nw", "ne", "sw", "se"];
        for (const dir of handles) {
          const hEl = box.createDiv({ cls: `my-anki-io-handle ${dir}` });
          hEl.addEventListener("pointerdown", (ev) => {
            if (ev.pointerType === "mouse" && ev.button !== 0) return;
            ev.stopPropagation();
            ev.preventDefault();

            const bounds = overlayLayer.getBoundingClientRect();
            if (bounds.width <= 0 || bounds.height <= 0) return;

            const preDragSnapshot = this.rects.map((item) => ({ ...item }));
            const startX = ev.clientX;
            const startY = ev.clientY;
            const orig = {
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height
            };

            const onMove = (moveEv) => {
              const dx = (moveEv.clientX - startX) / bounds.width;
              const dy = (moveEv.clientY - startY) / bounds.height;

              if (dir.includes("e")) {
                r.width = Math.max(0.02, Math.min(1 - orig.left, orig.width + dx));
              }
              if (dir.includes("s")) {
                r.height = Math.max(0.02, Math.min(1 - orig.top, orig.height + dy));
              }
              if (dir.includes("w")) {
                const newLeft = Math.max(
                  0,
                  Math.min(orig.left + orig.width - 0.02, orig.left + dx)
                );
                r.width = orig.width + (orig.left - newLeft);
                r.left = newLeft;
              }
              if (dir.includes("n")) {
                const newTop = Math.max(
                  0,
                  Math.min(orig.top + orig.height - 0.02, orig.top + dy)
                );
                r.height = orig.height + (orig.top - newTop);
                r.top = newTop;
              }
              applyRectStyle(box, r);
            };

            registerWindowDrag(
              onMove,
              () => {
                if (
                  r.left !== orig.left ||
                  r.top !== orig.top ||
                  r.width !== orig.width ||
                  r.height !== orig.height
                ) {
                  this.pushUndoSnapshot(preDragSnapshot);
                }
                this.refreshUI();
              },
              ev.pointerId
            );
          });
        }

        // Clicking & dragging the shape body
        box.addEventListener("pointerdown", (ev) => {
          if (ev.pointerType === "mouse" && ev.button !== 0) return;
          ev.stopPropagation();
          ev.preventDefault();

          if (ev.shiftKey) {
            if (this.selectedIndices.has(idx)) {
              this.selectedIndices.delete(idx);
            } else {
              this.selectedIndices.add(idx);
            }
            updateSelectionClasses();
            return;
          }

          if (!this.selectedIndices.has(idx)) {
            this.selectedIndices.clear();
            this.selectedIndices.add(idx);
          }
          updateSelectionClasses();

          const bounds = overlayLayer.getBoundingClientRect();
          if (bounds.width <= 0 || bounds.height <= 0) return;

          const preDragSnapshot = this.rects.map((item) => ({ ...item }));
          const startX = ev.clientX;
          const startY = ev.clientY;
          const origPositions = Array.from(this.selectedIndices).map((sIdx) => ({
            sIdx,
            left: this.rects[sIdx].left,
            top: this.rects[sIdx].top,
            width: this.rects[sIdx].width,
            height: this.rects[sIdx].height
          }));

          const onMove = (moveEv) => {
            const dx = (moveEv.clientX - startX) / bounds.width;
            const dy = (moveEv.clientY - startY) / bounds.height;
            for (const item of origPositions) {
              const target = this.rects[item.sIdx];
              if (target) {
                target.left = Math.max(0, Math.min(1 - item.width, item.left + dx));
                target.top = Math.max(0, Math.min(1 - item.height, item.top + dy));
                applyRectStyle(this.shapeEls[item.sIdx], target);
              }
            }
          };

          registerWindowDrag(
            onMove,
            () => {
              const didMove = origPositions.some((item) => {
                const cur = this.rects[item.sIdx];
                return cur && (cur.left !== item.left || cur.top !== item.top);
              });
              if (didMove) {
                this.pushUndoSnapshot(preDragSnapshot);
              }
              this.refreshUI();
            },
            ev.pointerId
          );
        });
      });
    };

    this.refreshUI = () => {
      renderShapes();
      updateToolbarState();
    };

    // Clicking or drawing on the empty overlay area:
    // - A simple click immediately deselects all shapes (nothing selected).
    // - Dragging beyond the minimum threshold creates and selects a new shape.
    overlayLayer.addEventListener("pointerdown", (ev) => {
      if (ev.target !== overlayLayer) return;
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      ev.preventDefault();

      // Immediately clear selection when clicking away onto empty canvas
      if (this.selectedIndices.size > 0) {
        this.selectedIndices.clear();
        updateSelectionClasses();
      }

      const bounds = overlayLayer.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const preDrawSnapshot = this.rects.map((item) => ({ ...item }));
      const startX = Math.max(0, Math.min(1, (ev.clientX - bounds.left) / bounds.width));
      const startY = Math.max(0, Math.min(1, (ev.clientY - bounds.top) / bounds.height));

      const maxExistingNum = this.rects.reduce(
        (max, item) => Math.max(max, item.clozeNum || 0),
        0
      );

      let newShape = null;
      let draftEl = null;

      const onMove = (moveEv) => {
        const curX = Math.max(
          0,
          Math.min(1, (moveEv.clientX - bounds.left) / bounds.width)
        );
        const curY = Math.max(
          0,
          Math.min(1, (moveEv.clientY - bounds.top) / bounds.height)
        );
        const w = Math.abs(curX - startX);
        const h = Math.abs(curY - startY);

        if (!newShape) {
          if (w < 0.015 && h < 0.015) return;
          newShape = {
            shape: this.activeTool === "ellipse" ? "ellipse" : "rect",
            clozeNum: maxExistingNum + 1,
            left: Math.min(startX, curX),
            top: Math.min(startY, curY),
            width: w,
            height: h
          };
          this.rects.push(newShape);
          this.selectedIndices.clear();
          this.selectedIndices.add(this.rects.length - 1);

          draftEl = overlayLayer.createDiv({
            cls: `my-anki-io-shape ${
              newShape.shape === "ellipse" ? "is-ellipse" : "is-rect"
            } is-selected`
          });
          draftEl.style.backgroundColor = getOcclusionColor(newShape.clozeNum);
          draftEl.createSpan({
            cls: "my-anki-io-shape-label",
            text: String(newShape.clozeNum)
          });
          this.shapeEls[this.rects.length - 1] = draftEl;
          applyRectStyle(draftEl, newShape);
        } else {
          newShape.left = Math.min(startX, curX);
          newShape.top = Math.min(startY, curY);
          newShape.width = w;
          newShape.height = h;
          applyRectStyle(draftEl, newShape);
        }
      };

      const onUp = () => {
        if (newShape && (newShape.width < 0.015 || newShape.height < 0.015)) {
          this.rects.pop();
          this.selectedIndices.clear();
        } else if (newShape) {
          this.pushUndoSnapshot(preDrawSnapshot);
        }
        this.refreshUI();
      };

      registerWindowDrag(onMove, onUp, ev.pointerId);
    });

    imgEl.addEventListener("load", () => {
      this.refreshUI();
    });
    imgEl.addEventListener("error", () => {
      if (!stage.querySelector(".my-anki-io-img-error")) {
        stage.createDiv({
          cls: "my-anki-preview-box my-anki-io-img-error",
          text: t(
            `Bild konnte nicht geladen werden: ${this.imageRef}`,
            `Failed to load image: ${this.imageRef}`
          )
        });
      }
    });
    this.refreshUI();

    // Footer: hint on left, Cancel + Save (+ Save & Sync on Desktop) on right
    const footer = contentEl.createDiv({ cls: "my-anki-io-footer" });
    footer.createDiv({
      cls: "my-anki-io-hint",
      text: t("Shift + Klick = Mehrere auswählen", "Shift + Click = Select multiple")
    });

    const btnGroup = footer.createDiv({ cls: "my-anki-io-tools-left" });
    const cancelBtn = btnGroup.createEl("button", { text: t("Abbrechen", "Cancel") });
    cancelBtn.addEventListener("click", () => this.close());

    const isMobile = this.plugin.isMobile();
    const saveBtn = btnGroup.createEl("button", {
      text: t("Speichern", "Save"),
      cls: isMobile ? "mod-cta" : ""
    });
    this.saveBtn = saveBtn;
    saveBtn.addEventListener("click", async () => {
      await this.saveOcclusionToNote(false);
    });

    if (!isMobile) {
      const saveAndSyncBtn = btnGroup.createEl("button", {
        text: t("Speichern & Sync", "Save & Sync"),
        cls: "mod-cta"
      });
      this.saveAndSyncBtn = saveAndSyncBtn;
      saveAndSyncBtn.addEventListener("click", async () => {
        await this.saveOcclusionToNote(true);
      });
    }
  }

  async saveOcclusionToNote(triggerSync = false) {
    if (this.isSaving) return;
    if (this.commitPendingIdInput) {
      this.commitPendingIdInput();
    }
    this.isSaving = true;
    if (this.saveBtn) this.saveBtn.disabled = true;
    if (this.saveAndSyncBtn) this.saveAndSyncBtn.disabled = true;
    try {
      let outcome = "error";
      const transformNote = (content) => {
        const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
        const lines = content.replace(/\r\n/g, "\n").split("\n");

        const currentItems = findImagesAndOcclusionsInNote(content);
        const sameKindAndRef = currentItems.filter(
          (it) => it.kind === this.currentItem.kind && it.imageRef === this.currentItem.imageRef
        );
        sameKindAndRef.sort(
          (a, b) =>
            Math.abs(a.startLine - this.currentItem.startLine) -
              Math.abs(b.startLine - this.currentItem.startLine) ||
            Math.abs((a.matchStart ?? 0) - (this.currentItem.matchStart ?? 0)) -
              Math.abs((b.matchStart ?? 0) - (this.currentItem.matchStart ?? 0))
        );
        const matchedItem =
          sameKindAndRef[0] ||
          currentItems.find((it) => it.imageRef === this.imageRef);

        if (!matchedItem) {
          outcome = "not_found";
          return content;
        }

        this.currentItem = matchedItem;
        const start = matchedItem.startLine;
        const end = matchedItem.endLine;

        if (this.rects.length === 0) {
          if (matchedItem.kind === "occlusion-block") {
            let removeCount = end - start + 1;
            if (
              end + 1 < lines.length &&
              /^\s*<!--\s*anki:\d+\s*-->\s*$/i.test(lines[end + 1])
            ) {
              removeCount++;
            }
            lines.splice(start, removeCount, `![[${this.imageRef}]]`);
            outcome = "reverted";
            return lines.join(lineEnding);
          }
          outcome = "no_rects";
          return content;
        }

        const blockText = serializeOcclusionBlock({
          imageRef: this.imageRef,
          header: this.header,
          extra: this.extra,
          mode: this.mode,
          rects: this.rects
        });

        if (
          matchedItem.kind === "image-line" &&
          typeof matchedItem.matchStart === "number" &&
          typeof matchedItem.matchEnd === "number"
        ) {
          const origLine = lines[start] || "";
          const beforeText = origLine.slice(0, matchedItem.matchStart).trimEnd();
          const afterText = origLine.slice(matchedItem.matchEnd).trimStart();
          const replacementLines = [];
          if (beforeText) {
            replacementLines.push(beforeText);
          }
          replacementLines.push(...blockText.split("\n"));
          if (afterText) {
            replacementLines.push(afterText);
          }
          lines.splice(start, end - start + 1, ...replacementLines);
        } else {
          lines.splice(start, end - start + 1, ...blockText.split("\n"));
        }
        outcome = "saved";
        return lines.join(lineEnding);
      };

      if (typeof this.app.vault.process === "function") {
        await this.app.vault.process(this.file, (latestContent) =>
          transformNote(latestContent)
        );
      } else {
        const content = await this.app.vault.read(this.file);
        const nextContent = transformNote(content);
        if (nextContent !== content) {
          await this.app.vault.modify(this.file, nextContent);
        }
      }

      if (outcome === "not_found") {
        new obsidian.Notice(
          t(
            "Zielbild oder Occlusion-Block wurde in der Notiz nicht mehr gefunden. Speichern abgebrochen, um Datenverlust zu vermeiden.",
            "Target image or occlusion block was no longer found in the note. Save aborted to prevent data loss."
          ),
          7000
        );
        return;
      }

      if (outcome === "no_rects") {
        new obsidian.Notice(
          t(
            "Bitte ziehe mindestens ein Rechteck oder eine Ellipse auf dem Bild auf.",
            "Please draw at least one rectangle or ellipse on the image."
          )
        );
        return;
      }

      if (outcome === "reverted") {
        new obsidian.Notice(
          t(
            "Alle Formen gelöscht – zurück zum normalen Bild umgewandelt.",
            "All shapes deleted – reverted to standard image."
          )
        );
        this.close();
        return;
      }

      const uniqueCards = new Set(this.rects.map((r) => r.clozeNum)).size;
      new obsidian.Notice(
        t(
          `Image Occlusion gespeichert (${this.rects.length} Formen → ${uniqueCards} Anki-Karte${
            uniqueCards === 1 ? "" : "n"
          }).`,
          `Image Occlusion saved (${this.rects.length} shapes → ${uniqueCards} Anki card${
            uniqueCards === 1 ? "" : "s"
          }).`
        )
      );
      this.close();

      if (triggerSync) {
        await this.plugin.syncSingleNote(this.file, true);
      }
    } catch (err) {
      console.error("[my-anki-sync] Failed to save Image Occlusion:", err);
      new obsidian.Notice(
        t(
          `Fehler beim Speichern der Image Occlusion: ${err.message}`,
          `Failed to save Image Occlusion: ${err.message}`
        ),
        7000
      );
    } finally {
      this.isSaving = false;
      if (this.saveBtn) this.saveBtn.disabled = false;
      if (this.saveAndSyncBtn) this.saveAndSyncBtn.disabled = false;
    }
  }
}

/**
 * Modal to quickly set or change the Anki Deck / Category for the active note.
 */
class SetDeckModal extends obsidian.Modal {
  constructor(app, plugin, file, currentDeck, existingAnkiDecks = []) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.deckValue =
      currentDeck === "Default" || currentDeck === "Standard" ? "" : currentDeck;
    this.existingAnkiDecks = existingAnkiDecks;
    this.isSaving = false;
    this.focusTimer = null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", {
      text: t("Anki-Deck / Kategorie festlegen", "Set Anki Deck / Category")
    });

    let deckInput = null;
    new obsidian.Setting(contentEl)
      .setName(t("Ziel-Deck", "Target Deck"))
      .setDesc(
        t(
          "Trenne Unterdecks mit '/' oder '::' (z. B. Verteilte-Systeme 1 / Systemmodelle)",
          "Separate subdecks with '/' or '::' (e.g. Distributed Systems 1 / System Models)"
        )
      )
      .addText((text) => {
        deckInput = text;
        text
          .setPlaceholder(
            t(
              "Verteilte-Systeme 1 / Systemmodelle",
              "Distributed Systems 1 / System Models"
            )
          )
          .setValue(this.deckValue)
          .onChange((val) => {
            this.deckValue = val;
          });
        text.inputEl.style.width = "100%";
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            this.saveDeckToNote();
          }
        });
        this.focusTimer = setTimeout(() => {
          this.focusTimer = null;
          text.inputEl.focus();
        }, 50);
      });

    if (this.existingAnkiDecks.length > 0) {
      new obsidian.Setting(contentEl)
        .setName(
          t("Aus vorhandenen Anki-Decks wählen", "Choose from existing Anki decks")
        )
        .addDropdown((drop) => {
          drop.addOption("", t("— Deck auswählen —", "— Select deck —"));
          for (const d of this.existingAnkiDecks) {
            drop.addOption(d, d);
          }
          drop.onChange((val) => {
            if (val) {
              this.deckValue = val;
              if (deckInput) {
                deckInput.setValue(val);
                deckInput.inputEl.focus();
              }
            }
          });
        });
    }

    const btnRow = contentEl.createDiv({ cls: "my-anki-io-footer" });
    const saveBtn = btnRow.createEl("button", {
      text: t("Speichern", "Save"),
      cls: "mod-cta"
    });
    saveBtn.addEventListener("click", () => this.saveDeckToNote());
  }

  async saveDeckToNote() {
    if (this.isSaving) return;
    this.isSaving = true;
    try {
      const normalized = normalizeDeckString(this.deckValue);
      if (!normalized) {
        new obsidian.Notice(
          t("Bitte einen gültigen Deck-Namen eingeben.", "Please enter a valid deck name.")
        );
        return;
      }

      const transformDeck = (content) => {
        const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
        const lines = content.replace(/\r\n/g, "\n").split("\n");
        let updated = false;

        let frontmatterEnd = -1;
        if (lines.length > 0 && lines[0].replace(/^\uFEFF/, "").trim() === "---") {
          for (let i = 1; i < lines.length; i++) {
            if (lines[i].trim() === "---" || lines[i].trim() === "...") {
              frontmatterEnd = i;
              break;
            }
          }
        }

        if (frontmatterEnd > 0) {
          for (let i = 1; i < frontmatterEnd; i++) {
            if (/^(?:deck|kategorie|category|anki-deck|ankiDeck)\s*:/i.test(lines[i])) {
              lines[i] = `deck: ${formatYamlDeckValue(normalized)}`;
              updated = true;
              break;
            }
          }
        }

        if (!updated) {
          const scanStart = frontmatterEnd >= 0 ? frontmatterEnd + 1 : 0;
          const { lineInBlock } = computeBlockLines(lines, scanStart);
          for (let i = scanStart; i < lines.length; i++) {
            if (lineInBlock[i]) continue;
            if (INLINE_DECK_DIRECTIVE_REGEX.test(lines[i])) {
              lines[i] = `deck: ${normalized}`;
              updated = true;
              break;
            }
          }
        }

        if (!updated) {
          if (frontmatterEnd > 0) {
            lines.splice(frontmatterEnd, 0, `deck: ${formatYamlDeckValue(normalized)}`);
          } else {
            const firstLine = lines[0] ? lines[0].trim() : "";
            const isTagOnlyLine =
              firstLine.startsWith("#") && !/^\s*#{1,6}\s+/.test(lines[0] || "");
            if (isTagOnlyLine) {
              lines.splice(1, 0, `deck: ${normalized}`);
            } else {
              lines.splice(0, 0, `deck: ${normalized}`);
            }
          }
        }

        return lines.join(lineEnding);
      };

      if (typeof this.app.vault.process === "function") {
        await this.app.vault.process(this.file, (latestContent) =>
          transformDeck(latestContent)
        );
      } else {
        const content = await this.app.vault.read(this.file);
        await this.app.vault.modify(this.file, transformDeck(content));
      }

      new obsidian.Notice(
        t(`Deck gesetzt auf: ${normalized}`, `Deck set to: ${normalized}`)
      );
      this.close();
    } catch (err) {
      console.error("[my-anki-sync] Failed to set deck in note:", err);
      new obsidian.Notice(
        t(
          `Fehler beim Speichern des Decks: ${err.message}`,
          `Failed to save deck: ${err.message}`
        ),
        7000
      );
    } finally {
      this.isSaving = false;
      if (this.saveBtn) this.saveBtn.disabled = false;
      if (this.saveAndSyncBtn) this.saveAndSyncBtn.disabled = false;
    }
  }

  onClose() {
    if (this.focusTimer) {
      clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    this.contentEl.empty();
  }
}

/**
 * Safely render Anki HTML inside Obsidian preview containers via DOMParser allowlist (no raw script/innerHTML injection).
 */
function renderSafeAnkiHtml(containerEl, rawHtml, notePath, plugin) {
  containerEl.empty();
  const str = String(rawHtml || "").trim();
  if (!str) return;

  const ALLOWED_TAGS = new Set([
    "div",
    "span",
    "p",
    "br",
    "strong",
    "b",
    "em",
    "i",
    "mark",
    "del",
    "s",
    "code",
    "pre",
    "ul",
    "ol",
    "li",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "blockquote",
    "a",
    "img",
    "hr"
  ]);

  const ownerDoc = containerEl.ownerDocument || document;

  const appendTextWithClozeHighlight = (parent, textVal) => {
    const clozeRe = /\{\{c(\d+)::((?:(?!\{\{)[\s\S])+?)(?:::([^}\n:]+?))?\}\}(?!\})/g;
    let lastIdx = 0;
    let m;
    while ((m = clozeRe.exec(textVal)) !== null) {
      if (m.index > lastIdx) {
        parent.appendChild(ownerDoc.createTextNode(textVal.slice(lastIdx, m.index)));
      }
      const badge = ownerDoc.createElement("span");
      badge.className = "my-anki-preview-cloze";
      badge.textContent = m[3] ? `[c${m[1]}: ${m[2]} (${m[3]})]` : `[c${m[1]}: ${m[2]}]`;
      parent.appendChild(badge);
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < textVal.length) {
      parent.appendChild(ownerDoc.createTextNode(textVal.slice(lastIdx)));
    }
  };

  const FORBIDDEN_TAGS = new Set([
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "svg",
    "math",
    "noscript",
    "template",
    "textarea",
    "title",
    "head",
    "meta",
    "link",
    "base"
  ]);

  const doc = new DOMParser().parseFromString(str, "text/html");
  const root = doc.body;
  if (!root) return;

  const cloneSafeNode = (srcNode, destParent) => {
    for (const child of Array.from(srcNode.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        appendTextWithClozeHighlight(destParent, child.textContent || "");
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = child.tagName.toLowerCase();
      if (FORBIDDEN_TAGS.has(tag)) {
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        cloneSafeNode(child, destParent);
        continue;
      }

      const el = ownerDoc.createElement(tag);
      const cls = child.getAttribute("class");
      if (cls) {
        const safeClasses = cls
          .split(/\s+/)
          .filter((c) => /^(?:my-anki-|language-)[a-zA-Z0-9_-]+$/.test(c))
          .join(" ");
        if (safeClasses) el.className = safeClasses;
      }

      if (tag === "a") {
        const href = (child.getAttribute("href") || "").trim();
        if (/^(?:https?:\/\/|mailto:|obsidian:\/\/)/i.test(href) && !/[\x00-\x1f\x7f]/.test(href)) {
          el.setAttribute("href", href);
          if (/^https?:\/\//i.test(href)) {
            el.setAttribute("target", "_blank");
            el.setAttribute("rel", "noopener noreferrer");
          }
        }
      } else if (tag === "img") {
        const rawSrc = (child.getAttribute("src") || "").trim();
        let resolvedSrc = "";
        if (
          (/^https?:\/\//i.test(rawSrc) || SAFE_DATA_IMAGE_URI_REGEX.test(rawSrc)) &&
          !/[\x00-\x1f\x7f]/.test(rawSrc)
        ) {
          resolvedSrc = rawSrc;
        } else if (
          rawSrc &&
          !/^[a-z][a-z0-9+.-]*:/i.test(rawSrc) &&
          plugin &&
          notePath
        ) {
          const mediaFile = plugin.findVaultMediaFile(rawSrc, notePath);
          if (mediaFile) {
            resolvedSrc = plugin.app.vault.getResourcePath(mediaFile);
          }
        }
        if (resolvedSrc) {
          el.setAttribute("src", resolvedSrc);
        }
        const alt = child.getAttribute("alt");
        if (alt) el.setAttribute("alt", alt);
        const w = child.getAttribute("width");
        const h = child.getAttribute("height");
        if (w && /^\d+$/.test(w)) el.setAttribute("width", w);
        if (h && /^\d+$/.test(h)) el.setAttribute("height", h);
        el.style.maxWidth = "100%";
        el.style.height = "auto";
      }

      cloneSafeNode(child, el);
      destParent.appendChild(el);
    }
  };

  cloneSafeNode(root, containerEl);
}

/**
 * Confirmation modal shown before deleting >= N cards in Anki.
 */
class ConfirmMassDeleteModal extends obsidian.Modal {
  constructor(app, totalCount, deferredItems, onDecision) {
    super(app);
    this.totalCount = totalCount;
    this.deferredItems = deferredItems;
    this.onDecision = onDecision;
    this.resolved = false;
  }

  resolveDecision(val) {
    if (!this.resolved) {
      this.resolved = true;
      this.onDecision(val);
    }
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", {
      text: t("Massenlöschung bestätigen", "Confirm Bulk Deletion")
    });

    const warnBox = contentEl.createDiv({ cls: "my-anki-warning-box" });
    warnBox.createEl("p", {
      text: t(
        `Achtung: Dieser Sync würde ${this.totalCount} Karte(n) dauerhaft aus Anki löschen.`,
        `Warning: This sync would permanently delete ${this.totalCount} card(s) from Anki.`
      )
    });

    const listEl = contentEl.createEl("ul", { cls: "my-anki-delete-preview-list" });
    let shown = 0;
    for (const item of this.deferredItems) {
      for (const entry of item.entries) {
        if (shown >= 10) break;
        const label =
          entry.front || `Anki ID ${entry.ankiId}`;
        listEl.createEl("li", {
          text: `${item.notePath}: ${label.slice(0, 80)}`
        });
        shown++;
      }
      if (shown >= 10) break;
    }
    if (this.totalCount > shown) {
      contentEl.createDiv({
        cls: "my-anki-io-hint",
        text: t(
          `… und ${this.totalCount - shown} weitere Karte(n).`,
          `… and ${this.totalCount - shown} more card(s).`
        )
      });
    }

    const footer = contentEl.createDiv({ cls: "my-anki-io-footer" });
    const cancelBtn = footer.createEl("button", {
      text: t("Löschen abbrechen", "Cancel deletion")
    });
    cancelBtn.addEventListener("click", () => {
      this.resolveDecision(false);
      this.close();
    });

    const confirmBtn = footer.createEl("button", {
      text: t(`${this.totalCount} Karte(n) löschen`, `Delete ${this.totalCount} card(s)`),
      cls: "mod-warning"
    });
    confirmBtn.addEventListener("click", () => {
      this.resolveDecision(true);
      this.close();
    });
  }

  onClose() {
    this.resolveDecision(false);
    this.contentEl.empty();
  }
}

/**
 * Modal that previews all recognized flashcards, rendered Anki HTML, and dry-run sync diff for a note.
 */
class CardPreviewModal extends obsidian.Modal {
  constructor(app, plugin, file, diffResult) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.diffResult = diffResult;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.modalEl.addClass("my-anki-preview-modal");

    contentEl.createEl("h3", {
      text: t(`Vorschau: ${this.file.basename}`, `Preview: ${this.file.basename}`)
    });

    const infoBox = contentEl.createDiv({ cls: "my-anki-preview-box" });
    const deckLine = infoBox.createDiv({ cls: "my-anki-preview-top-row" });
    const deckLeft = deckLine.createDiv();
    deckLeft.createSpan({ text: t("Anki-Deck: ", "Anki Deck: ") });
    deckLeft.createSpan({
      text: this.diffResult.deckName,
      cls: "my-anki-deck-badge"
    });

    deckLine.createSpan({
      text: this.diffResult.eligible
        ? t("Sync-aktiv", "Sync eligible")
        : t("Kein Erkennungs-Tag", "Missing detection tag"),
      cls: `my-anki-status-pill ${
        this.diffResult.eligible ? "is-eligible" : "is-ineligible"
      }`
    });

    const { summary } = this.diffResult;
    const summaryRow = infoBox.createDiv({ cls: "my-anki-preview-summary" });
    summaryRow.createSpan({
      text: t(
        `${this.diffResult.cards.length} Karte(n):`,
        `${this.diffResult.cards.length} card(s):`
      )
    });
    summaryRow.createSpan({
      text: t(`${summary.new} Neu`, `${summary.new} New`),
      cls: "my-anki-status-pill is-new"
    });
    summaryRow.createSpan({
      text: t(`${summary.updated} Geändert`, `${summary.updated} Updated`),
      cls: "my-anki-status-pill is-updated"
    });
    summaryRow.createSpan({
      text: t(`${summary.unchanged} Unverändert`, `${summary.unchanged} Unchanged`),
      cls: "my-anki-status-pill is-unchanged"
    });
    if (summary.toDelete > 0) {
      summaryRow.createSpan({
        text: t(`${summary.toDelete} Zu löschen`, `${summary.toDelete} To delete`),
        cls: "my-anki-status-pill is-delete"
      });
    }

    if (this.diffResult.toDelete.length > 0) {
      const warnBox = contentEl.createDiv({ cls: "my-anki-warning-box" });
      warnBox.createEl("strong", {
        text: t(
          "Beim nächsten Sync in Anki zu löschen:",
          "To be deleted from Anki on next sync:"
        )
      });
      const ul = warnBox.createEl("ul", { cls: "my-anki-delete-preview-list" });
      for (const delEntry of this.diffResult.toDelete) {
        ul.createEl("li", {
          text: delEntry.front || `Anki ID ${delEntry.ankiId}`
        });
      }
    }

    if (this.diffResult.cards.length === 0) {
      contentEl.createEl("p", {
        text: t(
          "Keine Karteikarten in dieser Notiz gefunden.",
          "No flashcards found in this note."
        )
      });
      return;
    }

    const listContainer = contentEl.createDiv();
    for (let i = 0; i < this.diffResult.cards.length; i++) {
      const { card, payload, status } = this.diffResult.cards[i];
      const cardBox = listContainer.createDiv({ cls: "my-anki-modal-card" });

      const header = cardBox.createDiv({ cls: "my-anki-modal-card-header" });
      const leftMeta = header.createDiv({ cls: "my-anki-modal-card-badges" });
      leftMeta.createSpan({
        text: `#${i + 1} ${card.type.toUpperCase()}`,
        cls: "my-anki-type-badge"
      });
      leftMeta.createSpan({
        text:
          status === "new"
            ? t("NEU", "NEW")
            : status === "updated"
            ? t("GEÄNDERT", "UPDATED")
            : t("UNVERÄNDERT", "UNCHANGED"),
        cls: `my-anki-status-pill is-${status}`
      });
      header.createSpan({
        text: `Deck: ${card.deckName}`
      });

      if (payload.fields.Context) {
        cardBox.createDiv({
          cls: "my-anki-preview-context",
          text: card.context
        });
      }

      if (card.type === "occlusion") {
        const frontDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
        frontDiv.createEl("strong", {
          text: t("Bildverdeckung: ", "Image Occlusion: ")
        });
        frontDiv.createSpan({
          text: `${card.occlusion?.header || card.occlusion?.imageRef} (${
            card.occlusion?.rects?.length || 0
          } ${t("Formen", "shapes")})`
        });
        const imgFile = this.plugin.findVaultMediaFile(
          card.occlusion?.imageRef,
          this.file.path
        );
        if (imgFile) {
          const thumb = cardBox.createEl("img", {
            cls: "my-anki-preview-thumb",
            attr: { src: this.app.vault.getResourcePath(imgFile) }
          });
          thumb.alt = card.occlusion?.imageRef || "";
        }
        if (payload.fields["Back Extra"]) {
          const backDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
          backDiv.createEl("strong", { text: t("Zusatzinfo: ", "Extra: ") });
          const bodySpan = backDiv.createDiv({ cls: "my-anki-preview-html" });
          renderSafeAnkiHtml(bodySpan, payload.fields["Back Extra"], this.file.path, this.plugin);
        }
      } else {
        const frontHtml =
          card.type === "cloze" ? payload.fields.Text : payload.fields.Front;
        const backHtml =
          card.type === "cloze" ? payload.fields.Extra : payload.fields.Back;

        const frontDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
        frontDiv.createEl("strong", {
          text: card.type === "cloze" ? "Cloze: " : t("Frage: ", "Question: ")
        });
        const frontHtmlBox = frontDiv.createDiv({ cls: "my-anki-preview-html" });
        renderSafeAnkiHtml(frontHtmlBox, frontHtml, this.file.path, this.plugin);

        if (backHtml) {
          const backDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
          backDiv.createEl("strong", { text: t("Antwort / Info: ", "Answer / Info: ") });
          const backHtmlBox = backDiv.createDiv({ cls: "my-anki-preview-html" });
          renderSafeAnkiHtml(backHtmlBox, backHtml, this.file.path, this.plugin);
        }
      }

      if (Array.isArray(payload.tags) && payload.tags.length > 0) {
        const tagRow = cardBox.createDiv({ cls: "my-anki-preview-tags" });
        for (const tag of payload.tags) {
          tagRow.createSpan({ text: `#${tag}`, cls: "my-anki-code-pill" });
        }
      }
    }

    if (!this.plugin.isMobile()) {
      const btnRow = contentEl.createDiv({ cls: "my-anki-io-footer" });
      btnRow.createDiv();
      const syncBtn = btnRow.createEl("button", {
        text: t("Jetzt synchronisieren", "Sync now"),
        cls: "mod-cta"
      });
      syncBtn.addEventListener("click", async () => {
        this.close();
        await this.plugin.syncSingleNote(this.file, true);
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Clean & Self-Explanatory Settings Tab for My Anki Sync (DE & EN)
 */
class MyAnkiSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /**
   * Helper to create a setting title with a visual inline code badge
   */
  createTitleWithBadge(titleText, codeText) {
    const frag = document.createDocumentFragment();
    frag.appendText(titleText);
    if (codeText) {
      const codeEl = document.createElement("code");
      codeEl.className = "my-anki-code-pill";
      codeEl.textContent = codeText;
      frag.appendChild(codeEl);
    }
    return frag;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const isMobile = this.plugin.isMobile();

    containerEl.createEl("h2", {
      text: t("My Anki Sync – Einstellungen", "My Anki Sync – Settings")
    });

    if (isMobile) {
      const mobileNotice = containerEl.createDiv({ cls: "my-anki-preview-box" });
      mobileNotice.setText(
        t(
          "Mobil-/Tablet-Modus: Du kannst hier Karteikarten-Syntax, Image Occlusions, Decks und die Kartenvorschau nutzen. Die Synchronisation mit Anki läuft ausschließlich über Obsidian am Desktop.",
          "Mobile / Tablet mode: Flashcard syntax, Image Occlusion editor, deck assignment, and card preview are available here. Anki synchronization runs on Desktop only."
        )
      );
    }

    // =========================================================================
    // 1. DECKS & NOTIZ-AUSWAHL
    // =========================================================================
    containerEl.createEl("div", {
      text: t("1. Decks & Notiz-Auswahl", "1. Decks & Note Selection"),
      cls: "my-anki-settings-header"
    });

    const isFolderMode = this.plugin.settings.deckMode === "folder";

    new obsidian.Setting(containerEl)
      .setName(t("Deck-Zuordnung", "Deck Assignment"))
      .setDesc(
        t(
          "Wie wird das Ziel-Deck in Anki kategorisiert?",
          "How should the target deck in Anki be determined?"
        )
      )
      .addDropdown((drop) =>
        drop
          .addOption(
            "manual",
            t(
              "Manuell in der Notiz (YAML / deck: / #Tag)",
              "Manual in note (YAML / deck: / #Tag)"
            )
          )
          .addOption(
            "folder",
            t(
              "Automatisch aus der Ordnerstruktur",
              "Automatically from folder structure"
            )
          )
          .setValue(isFolderMode ? "folder" : "manual")
          .onChange(async (value) => {
            this.plugin.settings.deckMode = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (!isFolderMode) {
      const howToBox = containerEl.createDiv({ cls: "my-anki-syntax-cheatsheet" });
      howToBox.setText(
        t(
          `Möglichkeit 1 – YAML-Frontmatter (ganz oben in der Notiz):\n` +
            `---\n` +
            `deck: Verteilte-Systeme 1::Systemmodelle\n` +
            `tags:\n` +
            `  - flashcards\n` +
            `---\n\n` +
            `Möglichkeit 2 – Direkt als Textzeile in der Notiz:\n` +
            `#flashcards\n` +
            `deck: Verteilte-Systeme 1 / Systemmodelle\n\n` +
            `Möglichkeit 3 – Direkt über einen Unter-Tag:\n` +
            `#anki/Verteilte-Systeme_1/Systemmodelle`,
          `Option 1 – YAML frontmatter (at the very top of the note):\n` +
            `---\n` +
            `deck: Distributed Systems 1::System Models\n` +
            `tags:\n` +
            `  - flashcards\n` +
            `---\n\n` +
            `Option 2 – Directly as a text line in the note:\n` +
            `#flashcards\n` +
            `deck: Distributed Systems 1 / System Models\n\n` +
            `Option 3 – Directly via a sub-tag:\n` +
            `#anki/Distributed_Systems_1/System_Models`
        )
      );
    } else {
      new obsidian.Setting(containerEl)
        .setName(t("Stopp-Ordner", "Stop Folders"))
        .setDesc(
          t(
            "Ordnernamen, die nicht Teil des Decknamens werden (kommagetrennt)",
            "Folder names excluded from the deck name (comma-separated)"
          )
        )
        .addText((text) =>
          text
            .setValue((this.plugin.settings.stopFolderNames || []).join(", "))
            .onChange((value) => {
              this.plugin.settings.stopFolderNames = value
                .split(/[,;\n]/)
                .map((s) => s.trim())
                .filter(Boolean);
              this.plugin.saveSettingsDebounced();
            })
        );

      new obsidian.Setting(containerEl)
        .setName(t("Stopp-Ordner Verhalten", "Stop Folder Behavior"))
        .setDesc(
          t(
            "Bei einem Stopp-Ordner den Pfad beenden oder nur diesen Ordner auslassen",
            "Stop path at a stop folder or only skip that folder"
          )
        )
        .addDropdown((drop) =>
          drop
            .addOption("stop", t("Ab Stopp-Ordner abschneiden", "Truncate at stop folder"))
            .addOption("skip", t("Nur Stopp-Ordner überspringen", "Only skip stop folder"))
            .setValue(this.plugin.settings.folderStopMode || "stop")
            .onChange(async (value) => {
              this.plugin.settings.folderStopMode = value;
              await this.plugin.saveSettings();
            })
        );

      new obsidian.Setting(containerEl)
        .setName(t("Maximale Ordnertiefe", "Maximum Folder Depth"))
        .setDesc(
          t(
            "0 = alle Ebenen, z. B. 2 = maximal 2 Ordnerebenen",
            "0 = all levels, e.g. 2 = at most 2 folder levels"
          )
        )
        .addText((text) => {
          text
            .setValue(String(this.plugin.settings.maxFolderDepth || 0))
            .onChange((value) => {
              const num = parseInt(value, 10);
              this.plugin.settings.maxFolderDepth =
                !isNaN(num) && num >= 0 ? num : 0;
              this.plugin.saveSettingsDebounced();
            });
          text.inputEl.style.width = "70px";
        });

      new obsidian.Setting(containerEl)
        .setName(
          t("Dateiname als Unterdeck anhängen", "Append Note Title as Subdeck")
        )
        .setDesc(
          t(
            "Erstellt ein zusätzliches Unterdeck mit dem Namen der Notiz",
            "Creates an additional subdeck using the note's file name"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(Boolean(this.plugin.settings.useNoteTitleAsSubdeck))
            .onChange(async (value) => {
              this.plugin.settings.useNoteTitleAsSubdeck = value;
              await this.plugin.saveSettings();
            })
        );
    }

    new obsidian.Setting(containerEl)
      .setName(t("Standard-Deck (Fallback)", "Default Deck (Fallback)"))
      .setDesc(
        t(
          "Falls in der Notiz kein eigenes Deck angegeben ist",
          "Used when no deck is specified in the note"
        )
      )
      .addText((text) =>
        text
          .setPlaceholder(t("Standard", "Default"))
          .setValue(this.plugin.settings.defaultDeck || "Standard")
          .onChange((value) => {
            this.plugin.settings.defaultDeck = value.trim() || "Standard";
            this.plugin.saveSettingsDebounced();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(t("Welche Notizen synchronisieren?", "Which Notes to Sync?"))
      .setDesc(
        t(
          "Nur markierte Notizen oder den gesamten Vault durchsuchen",
          "Only tagged notes or scan the entire vault"
        )
      )
      .addDropdown((drop) =>
        drop
          .addOption(
            "tags",
            t(
              "Nur Notizen mit Erkennungs-Tag (oder deck: Zeile)",
              "Only notes with detection tag (or deck: line)"
            )
          )
          .addOption(
            "all",
            t("Alle Notizen im Vault scannen", "Scan all notes in vault")
          )
          .setValue(this.plugin.settings.scanMode || "tags")
          .onChange(async (value) => {
            this.plugin.settings.scanMode = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if ((this.plugin.settings.scanMode || "tags") === "tags") {
      new obsidian.Setting(containerEl)
        .setName(t("Erkennungs-Tags", "Detection Tags"))
        .setDesc(
          t(
            "Notizen mit einem dieser Tags werden berücksichtigt",
            "Notes containing one of these tags will be synced"
          )
        )
        .addText((text) =>
          text
            .setPlaceholder("#flashcards, #cards, #anki")
            .setValue((this.plugin.settings.flashcardTags || []).join(", "))
            .onChange((value) => {
              this.plugin.settings.flashcardTags = value
                .split(/[,;\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((s) => (s.startsWith("#") ? s : `#${s}`));
              this.plugin.saveSettingsDebounced();
            })
        );
    }

    // =========================================================================
    // 2. KARTEN-SYNTAX (FRAGE & ANTWORT)
    // =========================================================================
    containerEl.createEl("div", {
      text: t("2. Karten-Syntax (Frage & Antwort)", "2. Card Syntax (Question & Answer)"),
      cls: "my-anki-settings-header"
    });

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Einzeilig: Einfach", "Single-Line: Basic"),
          t("Frage :: Antwort", "Question :: Answer")
        )
      )
      .setDesc(
        t(
          "Erstellt 1 Karte (Vorderseite → Rückseite)",
          "Creates 1 card (Front → Back)"
        )
      )
      .addText((text) => {
        text
          .setPlaceholder("::")
          .setValue(this.plugin.settings.singleLineSeparator)
          .onChange((value) => {
            this.plugin.settings.singleLineSeparator = value.trim() ? value : "::";
            this.plugin.saveSettingsDebounced();
          });
        text.inputEl.style.width = "80px";
      });

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Einzeilig: Beidseitig", "Single-Line: Reversed"),
          t("Frage ::: Antwort", "Question ::: Answer")
        )
      )
      .setDesc(
        t(
          "Erstellt 2 Karten (Vorwärts & Rückwärts)",
          "Creates 2 cards (Forward & Reverse)"
        )
      )
      .addText((text) => {
        text
          .setPlaceholder(":::")
          .setValue(this.plugin.settings.singleLineReversedSeparator)
          .onChange((value) => {
            this.plugin.settings.singleLineReversedSeparator = value.trim() ? value : ":::";
            this.plugin.saveSettingsDebounced();
          });
        text.inputEl.style.width = "80px";
      });

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Mehrzeilig: Einfach", "Multi-Line: Basic"),
          "?"
        )
      )
      .setDesc(
        t(
          "Trennzeichen allein auf einer Zeile zwischen Frage und Antwort",
          "Separator on its own line between question and answer"
        )
      )
      .addText((text) => {
        text
          .setPlaceholder("?")
          .setValue(this.plugin.settings.multilineSeparator)
          .onChange((value) => {
            this.plugin.settings.multilineSeparator = value.trim() || "?";
            this.plugin.saveSettingsDebounced();
          });
        text.inputEl.style.width = "80px";
      });

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Mehrzeilig: Beidseitig", "Multi-Line: Reversed"),
          "??"
        )
      )
      .setDesc(
        t(
          "Trennzeichen allein auf einer Zeile (Vorwärts & Rückwärts)",
          "Separator on its own line (Forward & Reverse)"
        )
      )
      .addText((text) => {
        text
          .setPlaceholder("??")
          .setValue(this.plugin.settings.multilineReversedSeparator)
          .onChange((value) => {
            this.plugin.settings.multilineReversedSeparator =
              value.trim() || "??";
            this.plugin.saveSettingsDebounced();
          });
        text.inputEl.style.width = "80px";
      });

    // =========================================================================
    // 3. LÜCKENTEXT (CLOZE) – JEDE OPTION EINZELN
    // =========================================================================
    containerEl.createEl("div", {
      text: t("3. Lückentext-Erkennung (Cloze)", "3. Cloze Deletion Detection"),
      cls: "my-anki-settings-header"
    });

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Markierungen als Lücke", "Highlights as Cloze"),
          "==Text=="
        )
      )
      .setDesc(
        t(
          "Wandelt ==Wort== oder ==1;;Wort;;Hinweis== in eine Lücke um",
          "Converts ==word== or ==1;;word;;hint== into a cloze deletion"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.convertHighlightsToClozes))
          .onChange(async (value) => {
            this.plugin.settings.convertHighlightsToClozes = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Geschweifte Klammern als Lücke", "Curly Brackets as Cloze"),
          "{{Text}}"
        )
      )
      .setDesc(
        t(
          "Wandelt {{Wort}} oder {{c1::Wort}} in eine Lücke um",
          "Converts {{word}} or {{c1::word}} into a cloze deletion"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.convertCurlyBracketsToClozes))
          .onChange(async (value) => {
            this.plugin.settings.convertCurlyBracketsToClozes = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(
        this.createTitleWithBadge(
          t("Fettgedrucktes als Lücke", "Bold Text as Cloze"),
          "**Text**"
        )
      )
      .setDesc(
        t(
          "Wandelt **Wort** oder **1;;Wort;;Hinweis** in eine Lücke um (nur für reine Karteikarten-Notizen empfohlen)",
          "Converts **word** or **1;;word;;hint** into a cloze deletion (recommended only for dedicated flashcard notes)"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.convertBoldTextToClozes))
          .onChange(async (value) => {
            this.plugin.settings.convertBoldTextToClozes = value;
            await this.plugin.saveSettings();
          })
      );

    // =========================================================================
    // 4. KARTEN-INHALT & VERHALTEN
    // =========================================================================
    containerEl.createEl("div", {
      text: t(
        "4. Karten-Inhalt & Synchronisations-Verhalten",
        "4. Card Content & Sync Behavior"
      ),
      cls: "my-anki-settings-header"
    });

    new obsidian.Setting(containerEl)
      .setName(t("Karten-ID Speicherung", "Card ID Storage"))
      .setDesc(
        t(
          "Wo soll sich das Plugin merken, welche Karte schon in Anki existiert?",
          "Where should the plugin store Anki card IDs?"
        )
      )
      .addDropdown((drop) =>
        drop
          .addOption(
            "internal",
            t(
              "Unsichtbar in Plugin-Datenbank (Empfohlen)",
              "Invisibly in plugin database (Recommended)"
            )
          )
          .addOption(
            "comment",
            t(
              "Als HTML-Kommentar in der Notiz (<!--anki:ID-->)",
              "As HTML comment in note (<!--anki:ID-->)"
            )
          )
          .setValue(this.plugin.settings.idStorageMode || "internal")
          .onChange(async (value) => {
            this.plugin.settings.idStorageMode = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(
        t("Überschriften-Pfad auf Karte anzeigen", "Show Heading Path on Card")
      )
      .setDesc(
        t(
          "Zeigt über der Frage die Kapitel-Überschrift an (z. B. Kapitel 1 > 1.2)",
          "Displays the section heading above the question (e.g. Chapter 1 > 1.2)"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.includeHeadingContext))
          .onChange(async (value) => {
            this.plugin.settings.includeHeadingContext = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(
        t("Obsidian-Link auf Karte einfügen", "Include Link to Obsidian Note")
      )
      .setDesc(
        t(
          "Fügt unten auf der Karte einen Direktlink zurück zur Obsidian-Notiz ein",
          "Adds a direct link back to the Obsidian note in the card footer"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.includeObsidianLink))
          .onChange(async (value) => {
            this.plugin.settings.includeObsidianLink = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName(
        t("Notiz-Tags nach Anki übernehmen", "Sync Note Tags to Anki")
      )
      .setDesc(
        t(
          "Überträgt #Tags aus der Obsidian-Notiz als Schlagwörter nach Anki",
          "Copies #tags from the Obsidian note to the Anki card"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.syncNoteTagsToAnki))
          .onChange(async (value) => {
            this.plugin.settings.syncNoteTagsToAnki = value;
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new obsidian.Setting(containerEl)
        .setName(
          t("Entfernte Tags auch in Anki entfernen", "Remove deleted tags in Anki")
        )
        .setDesc(
          t(
            "Entfernt vom Plugin gesetzte Schlagwörter in Anki, wenn sie aus Obsidian entfernt werden",
            "Removes plugin-synced tags in Anki when deleted in Obsidian"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.syncTagRemovals !== false)
            .onChange(async (value) => {
              this.plugin.settings.syncTagRemovals = value;
              await this.plugin.saveSettings();
            })
        );

      new obsidian.Setting(containerEl)
        .setName(
          t("Gelöschte Karten auch in Anki löschen", "Delete Removed Cards in Anki")
        )
        .setDesc(
          t(
            "Entfernt Karten aus Anki, wenn sie in der Notiz gelöscht wurden",
            "Deletes cards from Anki when they are removed from the note"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(Boolean(this.plugin.settings.deleteOrphanedCards))
            .onChange(async (value) => {
              this.plugin.settings.deleteOrphanedCards = value;
              await this.plugin.saveSettings();
            })
        );

      new obsidian.Setting(containerEl)
        .setName(
          t(
            "Sicherheitsabfrage ab X zu löschenden Karten",
            "Confirm bulk deletion threshold"
          )
        )
        .setDesc(
          t(
            "Zeigt eine Bestätigung vor dem Löschen in Anki (0 = ohne Rückfrage)",
            "Prompts before deleting this many or more cards in Anki (0 = disable)"
          )
        )
        .addText((text) => {
          text
            .setPlaceholder("5")
            .setValue(String(this.plugin.settings.massDeleteConfirmThreshold ?? 5))
            .onChange((value) => {
              const num = parseInt(value, 10);
              this.plugin.settings.massDeleteConfirmThreshold =
                !isNaN(num) && num >= 0 ? num : 5;
              this.plugin.saveSettingsDebounced();
            });
          text.inputEl.style.width = "70px";
        });

      new obsidian.Setting(containerEl)
        .setName(t("Beim Start automatisch synchronisieren", "Auto-sync on startup"))
        .setDesc(
          t(
            "Synchronisiert alle Notizen automatisch, sobald Obsidian gestartet ist",
            "Automatically syncs all notes once Obsidian has finished loading"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(Boolean(this.plugin.settings.autoSyncOnStartup))
            .onChange(async (value) => {
              this.plugin.settings.autoSyncOnStartup = value;
              await this.plugin.saveSettings();
            })
        );

      new obsidian.Setting(containerEl)
        .setName(t("Danach mit AnkiWeb synchronisieren", "Auto-sync AnkiWeb afterwards"))
        .setDesc(
          t(
            "Löst nach dem lokalen Übertragen automatisch den AnkiWeb-Sync in Anki Desktop aus",
            "Automatically triggers AnkiWeb sync in Anki Desktop after local sync"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(Boolean(this.plugin.settings.autoSyncAnkiWeb))
            .onChange(async (value) => {
              this.plugin.settings.autoSyncAnkiWeb = value;
              await this.plugin.saveSettings();
            })
        );

      // =========================================================================
      // 5. ANKICONNECT-VERBINDUNG (Nur Desktop)
      // =========================================================================
      containerEl.createEl("div", {
        text: t("5. AnkiConnect-Verbindung", "5. AnkiConnect Connection"),
        cls: "my-anki-settings-header"
      });

      new obsidian.Setting(containerEl)
        .setName(t("AnkiConnect-Adresse", "AnkiConnect Address"))
        .setDesc(
          t(
            "Standard: http://127.0.0.1:8765 (eigene IP und Port möglich)",
            "Default: http://127.0.0.1:8765 (custom IP and port supported)"
          )
        )
        .addText((text) =>
          text
            .setPlaceholder("http://127.0.0.1:8765")
            .setValue(this.plugin.settings.ankiConnectUrl || "http://127.0.0.1:8765")
            .onChange((value) => {
              this.plugin.settings.ankiConnectUrl = value.trim() || "http://127.0.0.1:8765";
              this.plugin.saveSettingsDebounced();
            })
        )
        .addButton((btn) =>
          btn
            .setButtonText(t("Verbindung testen", "Test connection"))
            .setCta()
            .onClick(async () => {
              btn.setDisabled(true);
              try {
                await this.plugin.testConnection();
              } finally {
                btn.setDisabled(false);
              }
            })
        )
        .addButton((btn) =>
          btn
            .setButtonText(t("Vorlagen & CSS aktualisieren", "Update templates & CSS"))
            .onClick(async () => {
              btn.setDisabled(true);
              try {
                await this.plugin.updateAnkiTemplates();
              } finally {
                btn.setDisabled(false);
              }
            })
        );
    }

    // =========================================================================
    // ERWEITERTE EINSTELLUNGEN (eingeklappt)
    // =========================================================================
    const advDetails = containerEl.createEl("details", { cls: "my-anki-details" });
    advDetails.createEl("summary", {
      text: t("Erweiterte Einstellungen", "Advanced Settings")
    });

    new obsidian.Setting(advDetails)
      .setName(t("Standard Image-Occlusion-Modus", "Default Image Occlusion mode"))
      .setDesc(
        t(
          "Legt fest, ob beim Lernen alle Boxen oder nur die aktive Box verdeckt sind",
          "Whether all masks or only the active mask are hidden during review"
        )
      )
      .addDropdown((drop) =>
        drop
          .addOption("hide-all", t("Alle verdecken (hide-all)", "Hide all (hide-all)"))
          .addOption("hide-one", t("Nur aktive verdecken (hide-one)", "Hide one (hide-one)"))
          .setValue(this.plugin.settings.defaultOcclusionMode || "hide-all")
          .onChange(async (value) => {
            this.plugin.settings.defaultOcclusionMode = value;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(advDetails)
      .setName(t("Deck-Präfix", "Deck prefix"))
      .setDesc(
        t(
          "Optionales Oberdeck für alle Karten (z. B. Studium)",
          "Optional parent deck prepended to all resolved decks (e.g. University)"
        )
      )
      .addText((text) =>
        text
          .setPlaceholder(t("z. B. Studium", "e.g. University"))
          .setValue(this.plugin.settings.deckPrefix || "")
          .onChange((value) => {
            this.plugin.settings.deckPrefix = value.trim();
            this.plugin.saveSettingsDebounced();
          })
      );

    new obsidian.Setting(advDetails)
      .setName(t("Ignorierte Ordner", "Ignored folders"))
      .setDesc(
        t(
          "Ordner, die niemals gescannt werden (kommagetrennt)",
          "Folders excluded from scanning (comma-separated)"
        )
      )
      .addText((text) =>
        text
          .setValue((this.plugin.settings.ignoredFolders || []).join(", "))
          .onChange((value) => {
            this.plugin.settings.ignoredFolders = value
              .split(/[,;\n]/)
              .map((s) => s.trim())
              .filter(Boolean);
            this.plugin.saveSettingsDebounced();
          })
      );

    new obsidian.Setting(advDetails)
      .setName(t("Ignorierte Tags", "Ignored tags"))
      .setDesc(
        t(
          "Notizen mit einem dieser Tags werden komplett übersprungen",
          "Notes containing any of these tags are skipped completely"
        )
      )
      .addText((text) =>
        text
          .setPlaceholder("#ignore-cards, #no-anki")
          .setValue((this.plugin.settings.ignoredTags || []).join(", "))
          .onChange((value) => {
            this.plugin.settings.ignoredTags = value
              .split(/[,;\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => (s.startsWith("#") ? s : `#${s}`));
            this.plugin.saveSettingsDebounced();
          })
      );

    new obsidian.Setting(advDetails)
      .setName(t("Mehrzeiliges End-Trennzeichen", "Multi-line end marker"))
      .setDesc(
        t(
          "Optionales Zeichen zum Beenden mehrzeiliger Antworten (leer = Leerzeile beendet Karte)",
          "Optional marker ending multi-line answers (empty = blank line ends card)"
        )
      )
      .addText((text) => {
        text
          .setPlaceholder("---")
          .setValue(this.plugin.settings.multilineEndMarker || "")
          .onChange((value) => {
            this.plugin.settings.multilineEndMarker = value.trim();
            this.plugin.saveSettingsDebounced();
          });
        text.inputEl.style.width = "100px";
      });

    new obsidian.Setting(advDetails)
      .setName(t("Kommentar-ID auf gleicher Zeile", "Inline comment ID on same line"))
      .setDesc(
        t(
          "Nur für den Kommentar-Speichermodus: hängt <!--anki:ID--> direkt ans Zeilenende einzeiliger Karten",
          "Comment storage mode only: appends <!--anki:ID--> directly at the end of single-line cards"
        )
      )
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.commentOnSameLine))
          .onChange(async (value) => {
            this.plugin.settings.commentOnSameLine = value;
            await this.plugin.saveSettings();
          })
      );

    if (!isMobile) {
      new obsidian.Setting(advDetails)
        .setName(t("AnkiConnect API-Schlüssel", "AnkiConnect API Key"))
        .setDesc(
          t(
            "Nur nötig, falls in AnkiConnect ein apiKey konfiguriert wurde",
            "Only needed if an apiKey is configured in AnkiConnect"
          )
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "off";
          text
            .setValue(this.plugin.settings.ankiConnectApiKey || "")
            .onChange((value) => {
              this.plugin.settings.ankiConnectApiKey = value.trim();
              this.plugin.saveSettingsDebounced();
            });
        });

      new obsidian.Setting(advDetails)
        .setName(t("Medien nach Anki hochladen", "Upload media to Anki"))
        .setDesc(
          t(
            "Lädt eingebettete Bilder und Audio-Dateien aus dem Vault nach Anki hoch",
            "Uploads embedded images and audio files from the vault to Anki"
          )
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.uploadMedia !== false)
            .onChange(async (value) => {
              this.plugin.settings.uploadMedia = value;
              await this.plugin.saveSettings();
            })
        );
    }
  }
}

/**
 * Main Obsidian Plugin Class
 */
class MyAnkiSyncPlugin extends obsidian.Plugin {
  async onload() {
    this.isUnloaded = false;
    this.isSyncing = false;
    this._saveQueue = Promise.resolve();
    this._pendingVaultEvents = [];
    this._openModals = new Set();
    this._saveDebounceTimer = null;
    this._hasPendingDebouncedSave = false;
    this._isTestingConnection = false;
    this._isUpdatingTemplates = false;
    this.lastContextMenuImage = null;
    this.lastContextMenuOnOcclusionTime = 0;
    await this.loadSettings();

    const isMobile = this.isMobile();

    if (!isMobile) {
      // Ribbon Icon: Sync all flashcards (Desktop only)
      this.addRibbonIcon(
        "layers",
        t(
          "My Anki Sync: Karteikarten mit Anki synchronisieren",
          "My Anki Sync: Sync flashcards with Anki"
        ),
        async () => {
          await this.syncAllNotes();
        }
      );

      // Clickable Status Bar Item (Desktop only)
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass("mod-clickable");
      this.statusBarItem.setAttribute(
        "aria-label",
        t("Anki-Sync-Menü öffnen", "Open Anki Sync menu")
      );
      this.registerDomEvent(this.statusBarItem, "click", (ev) => {
        this.openStatusBarMenu(ev);
      });
      this.updateStatusBar();
    }

    // Register Live Renderer for `~~~anki-occlusion` and `~~~image-occlusion` blocks in Obsidian
    for (const lang of ["anki-occlusion", "image-occlusion"]) {
      this.registerMarkdownCodeBlockProcessor(lang, (source, el, ctx) => {
        this.renderOcclusionBlockInNote(source, el, ctx);
      });
    }

    // 1. Capture-phase Right-Click detection on plain rendered images (`<img>` / `.image-embed`)
    this.registerDomEvent(
      document,
      "contextmenu",
      (ev) => {
        this.lastContextMenuImage = null;
        this.lastContextMenuOnOcclusionTime = 0;

        const target = ev.target;
        if (!target || !(target instanceof HTMLElement)) return;
        if (target.closest(".my-anki-io-modal")) return;

        if (target.closest(".my-anki-io-embed-card")) {
          this.lastContextMenuOnOcclusionTime = Date.now();
          return;
        }

        const imgEmbed = target.closest(".internal-embed.image-embed, .image-embed");
        const imgEl =
          target.tagName === "IMG" ? target : imgEmbed?.querySelector("img") || null;
        const isImgTag =
          Boolean(imgEl) &&
          Boolean(
            imgEl.closest(
              ".markdown-rendered, .cm-editor, .markdown-preview-view, .markdown-reading-view"
            )
          );

        if (!imgEmbed && !isImgTag) return;

        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile || activeFile.extension !== "md") return;

        let clickedImageRef = imgEmbed?.getAttribute("src") || "";

        if (!clickedImageRef && imgEl) {
          const rawSrc = imgEl.getAttribute("src") || "";
          const cleanUrl = safeDecodeURIComponent(rawSrc.split("?")[0].split("#")[0]);
          if (cleanUrl && !cleanUrl.startsWith("data:")) {
            clickedImageRef = cleanUrl.split("/").pop() || "";
          }
        }

        if (!clickedImageRef) {
          clickedImageRef =
            imgEmbed?.getAttribute("alt") ||
            imgEl?.getAttribute("alt") ||
            "";
        }

        if (!clickedImageRef) return;

        const normalizeRefBase = (val) =>
          safeDecodeURIComponent(String(val || "").trim())
            .replace(/\\/g, "/")
            .split("#")[0]
            .split("?")[0]
            .trim()
            .toLowerCase()
            .split("/")
            .pop();

        const targetBase = normalizeRefBase(clickedImageRef);
        let occurrenceIndex = 0;
        if (targetBase) {
          const clickedContainer = imgEmbed || imgEl;
          const noteRoot =
            clickedContainer.closest(
              ".markdown-rendered, .cm-editor, .markdown-preview-view, .markdown-reading-view"
            ) || document;
          const allCandidates = Array.from(
            noteRoot.querySelectorAll(".internal-embed.image-embed, .image-embed, img")
          ).filter((node) => {
            if (
              node.tagName === "IMG" &&
              node.closest(".internal-embed.image-embed, .image-embed")
            ) {
              return false;
            }
            if (node.closest(".my-anki-io-embed-card, .my-anki-io-modal")) {
              return false;
            }
            const nodeImg =
              node.tagName === "IMG" ? node : node.querySelector("img") || null;
            const nodeSrc =
              node.getAttribute("src") ||
              nodeImg?.getAttribute("src") ||
              node.getAttribute("alt") ||
              nodeImg?.getAttribute("alt") ||
              "";
            return normalizeRefBase(nodeSrc) === targetBase;
          });
          const foundIdx = allCandidates.indexOf(clickedContainer);
          if (foundIdx >= 0) {
            occurrenceIndex = foundIdx;
          }
        }

        this.lastContextMenuImage = {
          file: activeFile,
          imageRef: clickedImageRef,
          preferKind: "image-line",
          occurrenceIndex,
          timestamp: Date.now(),
          handled: false
        };
      },
      true
    );

    // Migrate internalCardState & pendingOfflineNotes when a note or folder is renamed or moved
    this.registerEvent(
      this.app.vault.on("rename", async (file, oldPath) => {
        if (!file || !oldPath) return;
        if (this.isSyncing) {
          this._pendingVaultEvents.push({ type: "rename", file, oldPath });
          return;
        }
        try {
          if (this.applyVaultRenameEvent(file, oldPath)) {
            await this.saveSettings();
          }
        } catch (err) {
          console.error("[my-anki-sync] Failed to process rename event:", err);
        }
      })
    );

    // Prune stale offline queue paths when notes or folders are deleted
    this.registerEvent(
      this.app.vault.on("delete", async (file) => {
        if (!file) return;
        if (this.isSyncing) {
          this._pendingVaultEvents.push({ type: "delete", file });
          return;
        }
        try {
          if (this.applyVaultDeleteEvent(file)) {
            await this.saveSettings();
          }
        } catch (err) {
          console.error("[my-anki-sync] Failed to process delete event:", err);
        }
      })
    );

    // 2. File Context Menu (adds Image Occlusion directly into Obsidian's standard image menu)
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file, source, leaf) => {
        if (
          this.lastContextMenuOnOcclusionTime &&
          Date.now() - this.lastContextMenuOnOcclusionTime < 1000
        ) {
          return;
        }
        if (!file) return;
        const ext = String(file.extension || "").toLowerCase();
        const isImageFile =
          IMAGE_EXT_NAME_REGEX.test(ext) ||
          IMAGE_EXT_REGEX.test(file.name || "");
        if (!isImageFile) return;

        const isExplorer =
          source === "file-explorer-context-menu" || source === "file-explorer";
        const recentCtx = this.getRecentContextMenuImage();
        if (isExplorer && !recentCtx) return;

        const noteFile =
          (leaf?.view?.file && leaf.view.file.extension === "md" && leaf.view.file) ||
          recentCtx?.file ||
          this.app.workspace.getActiveFile();
        if (!noteFile || noteFile.extension !== "md") return;
        if (menu._myAnkiIoAdded) return;

        menu._myAnkiIoAdded = true;
        if (recentCtx) {
          recentCtx.handled = true;
        }
        this.addImageOcclusionMenuItem(menu, noteFile, {
          imageRef: recentCtx?.imageRef || file.name,
          preferKind: recentCtx?.preferKind || "image-line",
          occurrenceIndex: recentCtx?.occurrenceIndex || 0
        });
      })
    );

    // 3. Editor Context Menu (if user right-clicks on a rendered image or markdown image text line)
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) => {
        if (!view?.file) return;
        const isOnOcclusionCard =
          this.lastContextMenuOnOcclusionTime &&
          Date.now() - this.lastContextMenuOnOcclusionTime < 1000;
        const cursorLine = editor.getCursor().line;
        const lineText = editor.getLine(cursorLine) || "";
        const isOcclusionImageLine = /^\s*(?:image|bild)\s*:/i.test(lineText);
        const hasImageOnLine =
          !isOcclusionImageLine && findImagesAndOcclusionsInNote(lineText).length > 0;
        const recentCtx = this.getRecentContextMenuImage(view.file.path);

        if (!isOnOcclusionCard && (recentCtx || hasImageOnLine) && !menu._myAnkiIoAdded) {
          menu._myAnkiIoAdded = true;
          if (recentCtx) {
            recentCtx.handled = true;
            this.addImageOcclusionMenuItem(menu, view.file, {
              imageRef: recentCtx.imageRef,
              preferKind: recentCtx.preferKind,
              occurrenceIndex: recentCtx.occurrenceIndex || 0
            });
          } else {
            this.addImageOcclusionMenuItem(menu, view.file, { cursorLine });
          }
        }

        menu.addItem((item) => {
          item
            .setTitle(t("Anki-Deck festlegen", "Set Anki deck"))
            .setIcon("folder")
            .onClick(() => {
              this.openSetDeckModal(view.file);
            });
        });

        menu.addItem((item) => {
          item
            .setTitle(t("Karteikarten-Vorschau", "Preview flashcards"))
            .setIcon("eye")
            .onClick(() => {
              this.previewActiveNote(view.file);
            });
        });

        if (!this.isMobile()) {
          menu.addItem((item) => {
            item
              .setTitle(t("Notiz mit Anki synchronisieren", "Sync note with Anki"))
              .setIcon("layers")
              .onClick(() => {
                this.syncSingleNote(view.file, true);
              });
          });
        }
      })
    );

    // Commands
    if (!isMobile) {
      this.addCommand({
        id: "sync-all-notes-to-anki",
        name: t(
          "Alle Karteikarten mit Anki synchronisieren (Vault)",
          "Sync all flashcards with Anki (Vault)"
        ),
        callback: async () => {
          await this.syncAllNotes();
        }
      });

      this.addCommand({
        id: "sync-active-note-to-anki",
        name: t(
          "Aktuelle Notiz mit Anki synchronisieren",
          "Sync active note with Anki"
        ),
        checkCallback: (checking) => {
          const activeFile = this.app.workspace.getActiveFile();
          if (activeFile && activeFile.extension === "md") {
            if (!checking) {
              this.syncSingleNote(activeFile, true);
            }
            return true;
          }
          return false;
        }
      });

      this.addCommand({
        id: "test-ankiconnect-connection",
        name: t("AnkiConnect-Verbindung testen", "Test AnkiConnect connection"),
        callback: async () => {
          await this.testConnection();
        }
      });

      this.addCommand({
        id: "update-anki-model-templates",
        name: t(
          "Anki-Notiztypen (Vorlagen & CSS) aktualisieren",
          "Update Anki note types (templates & CSS)"
        ),
        callback: async () => {
          await this.updateAnkiTemplates();
        }
      });
    }

    this.addCommand({
      id: "set-deck-for-active-note",
      name: t(
        "Deck / Kategorie für aktuelle Notiz festlegen",
        "Set deck / category for active note"
      ),
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile && activeFile.extension === "md") {
          if (!checking) {
            this.openSetDeckModal(activeFile);
          }
          return true;
        }
        return false;
      }
    });

    this.addCommand({
      id: "preview-cards-in-active-note",
      name: t(
        "Aktuelle Notiz: Erkannte Karteikarten & Deck anzeigen (Vorschau)",
        "Active note: Preview detected flashcards & deck"
      ),
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile && activeFile.extension === "md") {
          if (!checking) {
            this.previewActiveNote(activeFile);
          }
          return true;
        }
        return false;
      }
    });

    this.addCommand({
      id: "open-image-occlusion-at-cursor",
      name: t(
        "Image Occlusion für Bild erstellen / bearbeiten",
        "Create / edit Image Occlusion for image"
      ),
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile && activeFile.extension === "md") {
          if (!checking) {
            this.openImageOcclusionAtCursor(activeFile);
          }
          return true;
        }
        return false;
      }
    });

    // Settings Tab
    this.addSettingTab(new MyAnkiSettingTab(this.app, this));

    if (!isMobile && this.settings.autoSyncOnStartup) {
      this.app.workspace.onLayoutReady(() => {
        if (!this.isUnloaded && !this.isSyncing) {
          this.syncAllNotes();
        }
      });
    }
  }

  onunload() {
    this.isUnloaded = true;
    if (this._saveDebounceTimer) {
      clearTimeout(this._saveDebounceTimer);
      this._saveDebounceTimer = null;
    }
    if (this._hasPendingDebouncedSave) {
      this._hasPendingDebouncedSave = false;
      this.saveSettings().catch(() => {});
    }
    if (this._openModals instanceof Set) {
      for (const modal of Array.from(this._openModals)) {
        try {
          modal.close();
        } catch (_) {}
      }
      this._openModals.clear();
    }
    this.lastContextMenuImage = null;
    this.lastContextMenuOnOcclusionTime = 0;
  }

  openTrackedModal(modal) {
    if (!modal) return modal;
    if (!(this._openModals instanceof Set)) {
      this._openModals = new Set();
    }
    this._openModals.add(modal);
    const origOnClose =
      typeof modal.onClose === "function" ? modal.onClose.bind(modal) : null;
    modal.onClose = () => {
      this._openModals.delete(modal);
      if (origOnClose) {
        origOnClose();
      }
    };
    modal.open();
    return modal;
  }

  async flushActiveEditorIfMatching(file = null) {
    const view = this.app?.workspace?.getActiveViewOfType?.(obsidian.MarkdownView);
    if (
      view &&
      typeof view.save === "function" &&
      (!file || view.file?.path === file.path)
    ) {
      try {
        await view.save();
      } catch (_) {}
    }
  }

  isMobile() {
    return Boolean(obsidian.Platform && obsidian.Platform.isMobile);
  }

  updateStatusBar(customText = null) {
    if (!this.statusBarItem) return;
    if (customText) {
      this.statusBarItem.setText(customText);
      return;
    }
    const qLen = (this.settings.pendingOfflineNotes || []).length;
    if (qLen > 0) {
      this.statusBarItem.setText(
        t(`Anki Sync (${qLen} in Warteschlange)`, `Anki Sync (${qLen} queued)`)
      );
    } else {
      this.statusBarItem.setText(t("Anki Sync bereit", "Anki Sync ready"));
    }
  }

  openStatusBarMenu(ev) {
    const menu = new obsidian.Menu();
    const activeFile = this.app.workspace.getActiveFile();

    menu.addItem((item) => {
      item
        .setTitle(t("Alle Notizen synchronisieren", "Sync all notes"))
        .setIcon("layers")
        .onClick(() => {
          this.syncAllNotes();
        });
    });

    if (activeFile && activeFile.extension === "md") {
      menu.addItem((item) => {
        item
          .setTitle(
            t(`Aktuelle Notiz syncen (${activeFile.basename})`, `Sync active note (${activeFile.basename})`)
          )
          .setIcon("refresh-cw")
          .onClick(() => {
            this.syncSingleNote(activeFile, true);
          });
      });

      menu.addItem((item) => {
        item
          .setTitle(t("Karten-Vorschau (aktuelle Notiz)", "Preview flashcards (active note)"))
          .setIcon("eye")
          .onClick(() => {
            this.previewActiveNote(activeFile);
          });
      });
    }

    const pending = this.settings.pendingOfflineNotes || [];
    if (pending.length > 0) {
      menu.addSeparator();
      menu.addItem((item) => {
        item
          .setTitle(
            t(
              `Offline-Warteschlange leeren (${pending.length})`,
              `Clear offline queue (${pending.length})`
            )
          )
          .setIcon("trash-2")
          .onClick(async () => {
            try {
              this.settings.pendingOfflineNotes = [];
              await this.saveSettings();
            } catch (err) {
              console.error("[my-anki-sync] Failed to clear offline queue:", err);
              new obsidian.Notice(
                t("Fehler beim Leeren der Warteschlange.", "Failed to clear queue.")
              );
            }
          });
      });
      for (const p of pending.slice(0, 5)) {
        menu.addItem((item) => {
          item
            .setTitle(`• ${p}`)
            .setDisabled(true);
        });
      }
    }

    menu.showAtMouseEvent(ev);
  }

  async loadSettings() {
    const loaded = await this.loadData();
    const baseDefaults = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    this.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

    if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
      for (const [key, val] of Object.entries(loaded)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          continue;
        }
        this.settings[key] = val;
      }
    }

    // Migrate legacy folderBasedDecks setting into deckMode
    if (loaded && loaded.folderBasedDecks === true && loaded.deckMode !== "manual") {
      this.settings.deckMode = "folder";
    }
    delete this.settings.folderBasedDecks;
    delete this.settings.syncTarget;
    delete this.settings.mobileServerIp;
    delete this.settings.mobileSyncMode;
    delete this.settings.ankiMobileProfile;

    if (Object.prototype.toString.call(this.settings.internalCardState) !== "[object Object]") {
      this.settings.internalCardState = {};
    }
    const arrayKeys = [
      "pendingOfflineNotes",
      "flashcardTags",
      "ignoredFolders",
      "ignoredTags",
      "stopFolderNames",
      "defaultAnkiTags",
      "clozePatterns"
    ];
    for (const k of arrayKeys) {
      if (!Array.isArray(this.settings[k])) {
        this.settings[k] = Array.isArray(baseDefaults[k]) ? [...baseDefaults[k]] : [];
      }
    }
  }

  applyVaultRenameEvent(file, oldPath) {
    if (!file || !oldPath || file.path === oldPath) return false;
    let changed = false;

    const isFolder =
      (obsidian.TFolder && file instanceof obsidian.TFolder) ||
      (typeof file.extension === "undefined" && Array.isArray(file.children));

    if (isFolder) {
      const oldPrefix = oldPath.endsWith("/") ? oldPath : `${oldPath}/`;
      const newPrefix =
        !file.path || file.path === "/"
          ? ""
          : file.path.endsWith("/")
          ? file.path
          : `${file.path}/`;
      if (oldPrefix === newPrefix) return false;

      if (this.settings.internalCardState) {
        for (const key of Object.keys(this.settings.internalCardState)) {
          if (key.startsWith(oldPrefix)) {
            const newKey = newPrefix + key.slice(oldPrefix.length);
            this.settings.internalCardState[newKey] =
              this.settings.internalCardState[key];
            delete this.settings.internalCardState[key];
            changed = true;
          }
        }
      }

      if (Array.isArray(this.settings.pendingOfflineNotes)) {
        this.settings.pendingOfflineNotes = Array.from(
          new Set(
            this.settings.pendingOfflineNotes.map((p) => {
              if (p.startsWith(oldPrefix)) {
                changed = true;
                return newPrefix + p.slice(oldPrefix.length);
              }
              return p;
            })
          )
        );
      }
    } else if (file.extension === "md") {
      if (
        this.settings.internalCardState &&
        Object.prototype.hasOwnProperty.call(this.settings.internalCardState, oldPath)
      ) {
        this.settings.internalCardState[file.path] =
          this.settings.internalCardState[oldPath];
        delete this.settings.internalCardState[oldPath];
        changed = true;
      }
      if (Array.isArray(this.settings.pendingOfflineNotes)) {
        let updatedPending = false;
        this.settings.pendingOfflineNotes = Array.from(
          new Set(
            this.settings.pendingOfflineNotes.map((p) => {
              if (p === oldPath) {
                updatedPending = true;
                return file.path;
              }
              return p;
            })
          )
        );
        if (updatedPending) changed = true;
      }
    }

    return changed;
  }

  applyVaultDeleteEvent(file) {
    if (!file || !Array.isArray(this.settings.pendingOfflineNotes)) return false;
    const deletedPath = String(file.path || "");
    if (!deletedPath) return false;
    const prefix = deletedPath.endsWith("/") ? deletedPath : `${deletedPath}/`;
    let changed = false;
    const nextPending = this.settings.pendingOfflineNotes.filter((p) => {
      if (p === deletedPath || p.startsWith(prefix)) {
        changed = true;
        return false;
      }
      return true;
    });
    if (changed) {
      this.settings.pendingOfflineNotes = nextPending;
    }
    return changed;
  }

  async flushPendingVaultEvents() {
    if (!Array.isArray(this._pendingVaultEvents) || this._pendingVaultEvents.length === 0) {
      return;
    }
    const events = this._pendingVaultEvents.splice(0, this._pendingVaultEvents.length);
    let changed = false;
    for (const ev of events) {
      if (ev.type === "rename") {
        if (this.applyVaultRenameEvent(ev.file, ev.oldPath)) changed = true;
      } else if (ev.type === "delete") {
        if (this.applyVaultDeleteEvent(ev.file)) changed = true;
      }
    }
    if (changed && !this.isUnloaded) {
      try {
        await this.saveSettings();
      } catch (err) {
        console.error("[my-anki-sync] Failed to flush queued vault events:", err);
      }
    }
  }

  saveSettingsDebounced(delayMs = 300) {
    this._hasPendingDebouncedSave = true;
    if (this._saveDebounceTimer) {
      clearTimeout(this._saveDebounceTimer);
    }
    this._saveDebounceTimer = setTimeout(() => {
      this._saveDebounceTimer = null;
      this._hasPendingDebouncedSave = false;
      this.saveSettings().catch((err) => {
        console.error("[my-anki-sync] Failed to save settings:", err);
      });
    }, delayMs);
  }

  async saveSettings() {
    if (this._saveDebounceTimer) {
      clearTimeout(this._saveDebounceTimer);
      this._saveDebounceTimer = null;
    }
    this._hasPendingDebouncedSave = false;
    const queue = this._saveQueue || Promise.resolve();
    const run = queue.then(async () => {
      await this.saveData(this.settings);
      if (!this.isUnloaded) {
        this.updateStatusBar();
      }
    });
    this._saveQueue = run.catch(() => {});
    return run;
  }

  createAnkiClient() {
    return new AnkiConnectClient(
      this.settings,
      async (url, bodyStr, timeoutMs = 15000) => {
        const effectiveTimeout =
          Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
        const timeoutSecs = Math.round(effectiveTimeout / 1000);
        let timerId = null;
        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            reject(
              new Error(
                t(
                  `Zeitüberschreitung nach ${timeoutSecs} Sekunden`,
                  `Request timed out after ${timeoutSecs} seconds`
                )
              )
            );
          }, effectiveTimeout);
        });

        try {
          const reqPromise = obsidian.requestUrl({
            url,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: bodyStr
          });
          reqPromise.catch(() => {});
          const response = await Promise.race([reqPromise, timeoutPromise]);
          if (
            typeof response?.status === "number" &&
            (response.status < 200 || response.status >= 300)
          ) {
            throw new Error(`HTTP ${response.status}`);
          }
          return response.json;
        } finally {
          if (timerId !== null) clearTimeout(timerId);
        }
      }
    );
  }

  /**
   * Render an `anki-occlusion` block inside Obsidian's Live Preview / Reading View
   * with interactive click-to-reveal shapes and an "Bearbeiten" button!
   */
  renderOcclusionBlockInNote(source, el, ctx) {
    const parsed = parseOcclusionBlock(
      source,
      this.settings.defaultOcclusionMode || "hide-all"
    );
    el.empty();

    const cardWrap = el.createDiv({ cls: "my-anki-io-embed-card" });

    if (!parsed) {
      cardWrap.createEl("div", {
        text: t(
          "Ungültiger anki-occlusion Block (Bild oder Formen fehlen).",
          "Invalid anki-occlusion block (missing image or shapes)."
        )
      });
      return;
    }

    cardWrap.dataset.imageRef = parsed.imageRef;

    const uniqueIds = new Set(parsed.rects.map((r) => r.clozeNum)).size;
    const bar = cardWrap.createDiv({ cls: "my-anki-io-embed-bar" });
    bar.createSpan({
      text: t(
        `🎯 ${parsed.header || parsed.imageRef} (${parsed.rects.length} Formen → ${uniqueIds} Karte${
          uniqueIds === 1 ? "" : "n"
        })`,
        `🎯 ${parsed.header || parsed.imageRef} (${parsed.rects.length} shapes → ${uniqueIds} card${
          uniqueIds === 1 ? "" : "s"
        })`
      )
    });

    const btnGroup = bar.createDiv({ cls: "my-anki-io-toolgroup" });

    const toggleBtn = btnGroup.createEl("button", {
      text: t("Alle aufdecken / verdecken", "Reveal / hide all")
    });
    const editBtn = btnGroup.createEl("button", {
      text: t("Bearbeiten", "Edit"),
      cls: "mod-cta"
    });

    editBtn.addEventListener("click", async () => {
      try {
        const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
        if (file && file.extension === "md") {
          const sectionInfo = ctx.getSectionInfo ? ctx.getSectionInfo(el) : null;
          if (sectionInfo && typeof sectionInfo.lineStart === "number") {
            await this.openImageOcclusionAtLine(file, sectionInfo.lineStart);
          } else {
            await this.openImageOcclusionForImageRef(file, parsed.imageRef);
          }
        }
      } catch (err) {
        console.error("[my-anki-sync] Failed to open occlusion editor:", err);
        new obsidian.Notice(
          t("Fehler beim Öffnen des Image-Occlusion-Editors.", "Failed to open Image Occlusion editor.")
        );
      }
    });

    const mediaFile = this.findVaultMediaFile(parsed.imageRef, ctx.sourcePath);
    if (!mediaFile) {
      cardWrap.createEl("div", {
        text: t(
          `Bild nicht gefunden: ${parsed.imageRef}`,
          `Image not found: ${parsed.imageRef}`
        )
      });
      return;
    }

    const imgSrc = this.app.vault.getResourcePath(mediaFile);
    const stageDiv = cardWrap.createDiv({ cls: "my-anki-io-stage" });
    const canvasWrap = stageDiv.createDiv({ cls: "my-anki-io-canvas-wrap" });
    canvasWrap.createEl("img", { attr: { src: imgSrc, draggable: "false" } });
    const overlay = canvasWrap.createDiv({ cls: "my-anki-io-overlay" });
    overlay.style.cursor = "pointer";

    // Group elements by clozeNum so clicking one box with ID #1 reveals ALL boxes with ID #1!
    const boxesByClozeNum = new Map();
    const allBoxEls = [];

    for (const r of parsed.rects) {
      const box = overlay.createDiv({
        cls: `my-anki-io-shape ${r.shape === "ellipse" ? "is-ellipse" : "is-rect"}`
      });
      box.style.backgroundColor = getOcclusionColor(r.clozeNum);
      box.style.left = `${(r.left * 100).toFixed(2)}%`;
      box.style.top = `${(r.top * 100).toFixed(2)}%`;
      box.style.width = `${(r.width * 100).toFixed(2)}%`;
      box.style.height = `${(r.height * 100).toFixed(2)}%`;
      box.style.cursor = "pointer";
      box.createSpan({
        cls: "my-anki-io-shape-label",
        text: String(r.clozeNum)
      });

      if (!boxesByClozeNum.has(r.clozeNum)) {
        boxesByClozeNum.set(r.clozeNum, []);
      }
      boxesByClozeNum.get(r.clozeNum).push(box);
      allBoxEls.push(box);

      box.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const groupBoxes = boxesByClozeNum.get(r.clozeNum) || [box];
        const nextRevealed = !box.hasClass("is-revealed");
        for (const gb of groupBoxes) {
          gb.toggleClass("is-revealed", nextRevealed);
        }
      });
    }

    toggleBtn.addEventListener("click", () => {
      const allCurrentlyRevealed =
        allBoxEls.length > 0 && allBoxEls.every((b) => b.hasClass("is-revealed"));
      const nextState = !allCurrentlyRevealed;
      for (const b of allBoxEls) {
        b.toggleClass("is-revealed", nextState);
      }
    });
  }

  /**
   * Return recently right-clicked image metadata captured during the current contextmenu event.
   */
  getRecentContextMenuImage(expectedFilePath = null) {
    const info = this.lastContextMenuImage;
    if (!info) return null;
    if (Date.now() - info.timestamp > 1000) {
      this.lastContextMenuImage = null;
      return null;
    }
    if (expectedFilePath && info.file?.path !== expectedFilePath) {
      return null;
    }
    return info;
  }

  /**
   * Add the Image Occlusion action item to an Obsidian Menu instance.
   */
  addImageOcclusionMenuItem(
    menu,
    file,
    { imageRef = null, preferKind = "image-line", cursorLine = null, occurrenceIndex = 0 } = {}
  ) {
    menu.addItem((item) => {
      item
        .setTitle(t("Image Occlusion erstellen", "Create Image Occlusion"))
        .setIcon("image")
        .onClick(() => {
          if (imageRef) {
            this.openImageOcclusionForImageRef(file, imageRef, preferKind, occurrenceIndex);
          } else if (typeof cursorLine === "number") {
            this.openImageOcclusionAtLine(file, cursorLine);
          }
        });
    });
  }

  /**
   * Open the Image Occlusion Editor directly for the right-clicked image in `file`.
   */
  async openImageOcclusionForImageRef(
    file,
    clickedImageRef,
    preferKind = "image-line",
    occurrenceIndex = 0
  ) {
    try {
      if (!file || file.extension !== "md") return;
      const content = await this.app.vault.read(file);
      const items = findImagesAndOcclusionsInNote(content);

      const refClean = safeDecodeURIComponent(String(clickedImageRef || "").trim())
        .replace(/\\/g, "/")
        .split("#")[0]
        .split("?")[0]
        .trim()
        .toLowerCase();
      const refBase = refClean.split("/").pop();

      const matching = items.filter((it) => {
        const itLower = it.imageRef.toLowerCase();
        const itBase = itLower.split("/").pop();
        return itLower === refClean || itBase === refBase;
      });

      const preferredMatches = matching.filter((it) => it.kind === preferKind);
      const targetItem =
        preferredMatches[occurrenceIndex] ||
        preferredMatches[0] ||
        matching[matching.length - 1] ||
        null;

      if (!targetItem) {
        new obsidian.Notice(
          t(
            `Bild "${clickedImageRef}" in dieser Notiz nicht gefunden.`,
            `Image "${clickedImageRef}" not found in this note.`
          )
        );
        return;
      }

      this.openTrackedModal(new ImageOcclusionModal(this.app, this, file, targetItem));
    } catch (err) {
      console.error("[my-anki-sync] Failed to open occlusion for image ref:", err);
      new obsidian.Notice(
        t("Fehler beim Laden der Notiz für Image Occlusion.", "Failed to load note for Image Occlusion.")
      );
    }
  }

  /**
   * Open the Image Occlusion Editor for the image or block at `lineNumber`.
   */
  async openImageOcclusionAtLine(file, lineNumber) {
    try {
      if (!file || file.extension !== "md") return;
      const content = await this.app.vault.read(file);
      const items = findImagesAndOcclusionsInNote(content);
      const targetItem =
        items.find(
          (it) => lineNumber >= it.startLine && lineNumber <= it.endLine
        ) ||
        items.find(
          (it) =>
            Math.abs(lineNumber - it.startLine) <= 1 ||
            Math.abs(lineNumber - it.endLine) <= 1
        ) ||
        null;

      if (!targetItem) {
        new obsidian.Notice(
          t(
            "Kein Bild an dieser Zeilenposition gefunden.",
            "No image found at this line."
          )
        );
        return;
      }

      this.openTrackedModal(new ImageOcclusionModal(this.app, this, file, targetItem));
    } catch (err) {
      console.error("[my-anki-sync] Failed to open occlusion at line:", err);
      new obsidian.Notice(
        t("Fehler beim Öffnen des Image-Occlusion-Editors.", "Failed to open Image Occlusion editor.")
      );
    }
  }

  async openImageOcclusionAtCursor(file) {
    try {
      if (!file || file.extension !== "md") return;
      const view = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
      const cursorLine =
        view && view.file && view.file.path === file.path && view.editor
          ? view.editor.getCursor().line
          : null;

      const content = await this.app.vault.read(file);
      const items = findImagesAndOcclusionsInNote(content);
      if (items.length === 0) {
        new obsidian.Notice(
          t("Kein Bild in dieser Notiz gefunden.", "No image found in this note.")
        );
        return;
      }

      let targetItem = null;
      if (typeof cursorLine === "number") {
        targetItem =
          items.find((it) => cursorLine >= it.startLine && cursorLine <= it.endLine) ||
          items.find(
            (it) =>
              Math.abs(cursorLine - it.startLine) <= 1 ||
              Math.abs(cursorLine - it.endLine) <= 1
          ) ||
          null;
        if (!targetItem) {
          targetItem = [...items].sort(
            (a, b) => Math.abs(a.startLine - cursorLine) - Math.abs(b.startLine - cursorLine)
          )[0];
        }
      } else {
        targetItem = items[0];
      }

      this.openTrackedModal(new ImageOcclusionModal(this.app, this, file, targetItem));
    } catch (err) {
      console.error("[my-anki-sync] Failed to open occlusion at cursor:", err);
      new obsidian.Notice(
        t("Fehler beim Öffnen des Image-Occlusion-Editors.", "Failed to open Image Occlusion editor.")
      );
    }
  }

  async testConnection() {
    if (this.isMobile()) {
      new obsidian.Notice(
        t(
          "Synchronisation mit Anki ist nur am Desktop verfügbar.",
          "Anki sync is only available on desktop."
        )
      );
      return;
    }
    if (this._isTestingConnection) return;
    this._isTestingConnection = true;
    try {
      const client = this.createAnkiClient();
      const ver = await client.version();
      await client.ensureModels();
      const displayUrl = sanitizeUrlForDisplay(client.getEndpointUrl());
      new obsidian.Notice(
        t(
          `Verbunden mit ${displayUrl} (AnkiConnect v${ver}). Alle Notiztypen bereit!`,
          `Connected to ${displayUrl} (AnkiConnect v${ver}). All note types ready!`
        )
      );
    } catch (err) {
      new obsidian.Notice(
        t(`AnkiConnect Fehler: ${err.message}`, `AnkiConnect error: ${err.message}`),
        8000
      );
    } finally {
      this._isTestingConnection = false;
    }
  }

  async updateAnkiTemplates() {
    if (this.isMobile()) {
      new obsidian.Notice(
        t(
          "Synchronisation mit Anki ist nur am Desktop verfügbar.",
          "Anki sync is only available on desktop."
        )
      );
      return;
    }
    if (this._isUpdatingTemplates) return;
    this._isUpdatingTemplates = true;
    try {
      const client = this.createAnkiClient();
      await client.updateModels();
      new obsidian.Notice(
        t(
          "Anki-Notiztypen (Vorlagen & CSS) wurden erfolgreich aktualisiert!",
          "Anki note types (templates & CSS) updated successfully!"
        )
      );
    } catch (err) {
      new obsidian.Notice(
        t(
          `Fehler beim Aktualisieren der Vorlagen: ${err.message}`,
          `Failed to update templates: ${err.message}`
        ),
        8000
      );
    } finally {
      this._isUpdatingTemplates = false;
    }
  }

  async openSetDeckModal(file) {
    try {
      if (!file || file.extension !== "md") return;
      const content = await this.app.vault.read(file);
      const parsed = parseNote(content, file.path, this.settings, {
        forceScan: true
      });
      let ankiDecks = [];
      if (!this.isMobile()) {
        try {
          const client = this.createAnkiClient();
          ankiDecks = (await client.deckNames()) || [];
        } catch (_) {}
      }
      this.openTrackedModal(
        new SetDeckModal(this.app, this, file, parsed.deckName, ankiDecks)
      );
    } catch (err) {
      console.error("[my-anki-sync] Failed to open SetDeckModal:", err);
      new obsidian.Notice(
        t("Fehler beim Öffnen des Deck-Dialogs.", "Failed to open deck modal.")
      );
    }
  }

  async previewActiveNote(file) {
    try {
      if (!file || file.extension !== "md") return;
      await this.flushActiveEditorIfMatching(file);
      const content = await this.app.vault.read(file);
      const diffResult = previewNoteSyncDiff({
        notePath: file.path,
        content,
        vaultName: this.app.vault.getName(),
        settings: this.settings
      });
      this.openTrackedModal(new CardPreviewModal(this.app, this, file, diffResult));
    } catch (err) {
      console.error("[my-anki-sync] Failed to preview active note:", err);
      new obsidian.Notice(
        t("Fehler beim Erstellen der Kartenvorschau.", "Failed to open card preview.")
      );
    }
  }

  findVaultMediaFile(mediaRef, sourceNotePath = "") {
    const rawRef = String(mediaRef || "").trim();
    if (!rawRef) return null;
    const cleanRef = safeDecodeURIComponent(rawRef)
      .replace(/\\/g, "/")
      .split("#")[0]
      .split("?")[0]
      .trim();
    if (!cleanRef) return null;

    const normalizeVaultRelativePath = (relPath) => {
      const parts = [];
      for (const seg of String(relPath || "").replace(/\\/g, "/").split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
          if (parts.length === 0) return "";
          parts.pop();
        } else {
          parts.push(seg);
        }
      }
      return parts.join("/");
    };

    let targetFile = this.app.metadataCache.getFirstLinkpathDest(
      cleanRef,
      sourceNotePath
    );

    if (!targetFile) {
      const noteDir = sourceNotePath.includes("/")
        ? sourceNotePath.slice(0, sourceNotePath.lastIndexOf("/"))
        : "";
      const refBasenameLower = cleanRef.split("/").pop().toLowerCase();
      const normClean = normalizeVaultRelativePath(cleanRef);
      const normFromNoteDir = noteDir
        ? normalizeVaultRelativePath(`${noteDir}/${cleanRef}`)
        : "";

      const candidatePaths = new Set(
        [
          cleanRef,
          normClean,
          normFromNoteDir,
          noteDir ? `${noteDir}/${cleanRef}` : "",
          noteDir ? `${noteDir}/Attachements/${cleanRef}` : "",
          noteDir ? `${noteDir}/Attachments/${cleanRef}` : "",
          `Attachements/${cleanRef}`,
          `Attachments/${cleanRef}`
        ]
          .filter(Boolean)
          .map((p) => p.toLowerCase())
      );

      const allFiles = this.app.vault.getFiles();
      targetFile =
        allFiles.find((f) => candidatePaths.has(f.path.toLowerCase())) ||
        allFiles.find((f) => f.name.toLowerCase() === refBasenameLower) ||
        null;
    }

    return targetFile;
  }

  async resolveMediaBase64(mediaRef, sourceNotePath) {
    const targetFile = this.findVaultMediaFile(mediaRef, sourceNotePath);
    if (!targetFile) return null;

    const arrayBuffer = await this.app.vault.readBinary(targetFile);
    const base64 = encodeArrayBufferToBase64(arrayBuffer);
    return {
      filename: targetFile.name.toLowerCase(),
      base64
    };
  }

  async handleOfflineFallback(file, err) {
    if (this.settings.enableOfflineQueue !== false) {
      if (!this.settings.pendingOfflineNotes.includes(file.path)) {
        this.settings.pendingOfflineNotes.push(file.path);
        await this.saveSettings();
      }
      new obsidian.Notice(
        t(
          `Anki momentan nicht erreichbar. "${file.basename}" wurde in die Offline-Warteschlange (${this.settings.pendingOfflineNotes.length}) gelegt und wird beim nächsten Verbinden synchronisiert.`,
          `Anki currently unreachable. "${file.basename}" was added to the offline queue (${this.settings.pendingOfflineNotes.length}) and will be synced on next connection.`
        ),
        7000
      );
    } else {
      new obsidian.Notice(
        t(
          `Anki Sync fehlgeschlagen: ${err.message}`,
          `Anki sync failed: ${err.message}`
        ),
        8000
      );
    }
  }

  confirmMassDelete(totalCount, deferredItems) {
    return new Promise((resolve) => {
      this.openTrackedModal(
        new ConfirmMassDeleteModal(this.app, totalCount, deferredItems, resolve)
      );
    });
  }

  async executeDeferredDeletions(client, deferredDeletions, errorsOut) {
    if (this.isUnloaded) {
      return { deleted: 0, cancelled: true };
    }
    const { filteredItems, uniqueIds } = filterDeferredDeletions(
      deferredDeletions,
      this.settings.internalCardState
    );
    if (uniqueIds.length === 0) {
      return { deleted: 0, cancelled: false };
    }

    const rawThreshold = Number(this.settings.massDeleteConfirmThreshold ?? 5);
    const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 5;
    if (threshold > 0 && uniqueIds.length >= threshold) {
      const confirmed = await this.confirmMassDelete(
        uniqueIds.length,
        filteredItems
      );
      if (!confirmed || this.isUnloaded) {
        return { deleted: 0, cancelled: true };
      }
    }

    try {
      await client.deleteNotes(uniqueIds);
      for (const item of filteredItems) {
        const state = this.settings.internalCardState?.[item.notePath];
        if (!state) continue;
        for (const entry of item.entries) {
          delete state[`preserved_${entry.ankiId}`];
        }
        if (item.isDeletedNote && Object.keys(state).length === 0) {
          delete this.settings.internalCardState[item.notePath];
        }
      }
      return { deleted: uniqueIds.length, cancelled: false };
    } catch (delErr) {
      errorsOut.push(`Fehler beim Löschen entfernter Karten: ${delErr.message}`);
      return { deleted: 0, cancelled: false };
    }
  }

  async safeWriteUpdatedNoteContent(file, expectedOriginalContent, newContent) {
    if (typeof this.app.vault.process === "function") {
      let didWrite = false;
      await this.app.vault.process(file, (latestContent) => {
        if (latestContent !== expectedOriginalContent) {
          console.warn(
            `[my-anki-sync] Skipped updating ${file.path} because it changed during sync.`
          );
          return latestContent;
        }
        didWrite = true;
        return newContent;
      });
      return didWrite;
    }
    const currentContent = await this.app.vault.read(file);
    if (currentContent === expectedOriginalContent) {
      await this.app.vault.modify(file, newContent);
      return true;
    }
    console.warn(
      `[my-anki-sync] Skipped updating ${file.path} because it changed during sync.`
    );
    return false;
  }

  extractFileSyncContext(rawContent, filePath, forceScan = false) {
    const idSet = extractCommentIdsFromContent(rawContent);

    const parsed = parseNote(rawContent, filePath, this.settings, {
      forceScan
    });
    const hashSet = new Set();
    if (parsed.eligible && Array.isArray(parsed.cards)) {
      for (const card of parsed.cards) {
        if (card.hash) {
          hashSet.add(card.hash);
        }
      }
    }
    return { idSet, hashSet };
  }

  async collectVaultSyncContext(
    markdownFiles = null,
    pendingSet = null,
    trackedNotePaths = null
  ) {
    const files = markdownFiles || this.app.vault.getMarkdownFiles();
    const commentIdsByFile = new Map();
    const hashesByFile = new Map();
    const contentByPath = new Map();

    for (const mdFile of files) {
      if (this.isUnloaded) break;
      try {
        const raw = await this.app.vault.read(mdFile);
        contentByPath.set(mdFile.path, raw);
        const forceThis = Boolean(
          (pendingSet && pendingSet.has(mdFile.path)) ||
            (trackedNotePaths && trackedNotePaths.has(mdFile.path))
        );
        const { idSet, hashSet } = this.extractFileSyncContext(raw, mdFile.path, forceThis);
        commentIdsByFile.set(mdFile.path, idSet);
        hashesByFile.set(mdFile.path, hashSet);
      } catch (readErr) {
        console.warn(`[my-anki-sync] Could not read ${mdFile.path}:`, readErr);
      }
    }

    return { commentIdsByFile, hashesByFile, contentByPath };
  }

  buildGlobalExclusionSets(vaultContext, excludeFilePath) {
    const globalActiveAnkiIds = new Set();
    const globalActiveCardHashes = new Set();
    const otherNoteHashesByPath = new Map();

    for (const [path, idSet] of vaultContext.commentIdsByFile.entries()) {
      if (path === excludeFilePath) continue;
      for (const id of idSet) {
        globalActiveAnkiIds.add(id);
      }
    }

    for (const [path, hashSet] of vaultContext.hashesByFile.entries()) {
      if (path === excludeFilePath) continue;
      otherNoteHashesByPath.set(path, hashSet);
      for (const h of hashSet) {
        globalActiveCardHashes.add(h);
      }
    }

    return { globalActiveAnkiIds, globalActiveCardHashes, otherNoteHashesByPath };
  }

  async syncSingleNote(file, forceScan = false) {
    if (this.isMobile()) {
      new obsidian.Notice(
        t(
          "Synchronisation mit Anki ist nur am Desktop verfügbar.",
          "Anki sync is only available on desktop."
        )
      );
      return;
    }
    if (this.isSyncing) {
      new obsidian.Notice(
        t("Synchronisation läuft bereits...", "Sync is already running...")
      );
      return;
    }
    this.isSyncing = true;
    try {
      this.updateStatusBar(t("Anki Sync läuft...", "Anki Sync running..."));
      const client = this.createAnkiClient();
      await client.ensureModels();

      await this.flushActiveEditorIfMatching(file);
      const content = await this.app.vault.read(file);
      const pendingSet = new Set(this.settings.pendingOfflineNotes || []);
      const effectiveForceScan = forceScan || pendingSet.has(file.path);
      const trackedNotePaths = new Set(
        Object.keys(this.settings.internalCardState || {})
      );

      const preParsed = parseNote(content, file.path, this.settings, {
        forceScan: effectiveForceScan
      });
      const prevEntries = Object.values(
        this.settings.internalCardState?.[file.path] || {}
      );
      const prevIdSet = new Set(
        prevEntries.map((e) => e && e.ankiId).filter(Boolean)
      );
      const hasForeignCommentId = preParsed.cards.some(
        (c) => c.ankiId && !prevIdSet.has(c.ankiId)
      );
      const currentHashes = new Set(
        preParsed.cards.map((c) => c.hash).filter(Boolean)
      );
      const currentIds = new Set(
        preParsed.cards.map((c) => c.ankiId).filter(Boolean)
      );
      const hasMissingPrevCard = prevEntries.some(
        (e) =>
          e &&
          e.ankiId &&
          !currentIds.has(e.ankiId) &&
          (!e.hash || !currentHashes.has(e.hash))
      );

      const allOtherFiles = this.app.vault
        .getMarkdownFiles()
        .filter((f) => f.path !== file.path);
      const contextFiles =
        hasForeignCommentId || hasMissingPrevCard
          ? allOtherFiles
          : allOtherFiles.filter((f) => trackedNotePaths.has(f.path));

      const vaultContext = await this.collectVaultSyncContext(
        contextFiles,
        pendingSet,
        trackedNotePaths
      );
      const {
        globalActiveAnkiIds,
        globalActiveCardHashes,
        otherNoteHashesByPath
      } = this.buildGlobalExclusionSets(vaultContext, file.path);

      const deferredDeletions = [];
      const stats = await syncNoteWithAnki({
        notePath: file.path,
        content,
        vaultName: this.app.vault.getName(),
        settings: this.settings,
        client,
        forceScan: effectiveForceScan,
        globalActiveAnkiIds,
        globalActiveCardHashes,
        otherNoteHashesByPath,
        deferredDeletions,
        resolveMediaBase64: (ref, path) => this.resolveMediaBase64(ref, path),
        writeUpdatedNoteContent: async (newContent) => {
          await this.safeWriteUpdatedNoteContent(file, content, newContent);
        }
      });

      if (this.isUnloaded) {
        await this.saveSettings();
        return;
      }

      const delResult = await this.executeDeferredDeletions(
        client,
        deferredDeletions,
        stats.errors
      );
      stats.deleted += delResult.deleted;

      if (stats.errors.length === 0) {
        this.settings.pendingOfflineNotes = (
          this.settings.pendingOfflineNotes || []
        ).filter((p) => p !== file.path);
      }

      await this.saveSettings();

      if (delResult.cancelled) {
        new obsidian.Notice(
          t(
            "Löschung in Anki abgebrochen – entfernte Karten bleiben in Anki erhalten.",
            "Anki deletion cancelled – removed cards remain preserved."
          ),
          6000
        );
      }

      if (stats.errors.length === 0 && this.settings.autoSyncAnkiWeb) {
        try {
          await client.sync();
        } catch (syncErr) {
          new obsidian.Notice(
            t(
              `AnkiWeb-Sync fehlgeschlagen: ${syncErr.message}`,
              `AnkiWeb sync failed: ${syncErr.message}`
            ),
            6000
          );
        }
      }

      if (stats.errors.length > 0) {
        new obsidian.Notice(
          t(
            `Sync mit Fehlern (${file.basename}): ${stats.errors[0]}`,
            `Sync completed with errors (${file.basename}): ${stats.errors[0]}`
          ),
          8000
        );
      } else {
        new obsidian.Notice(
          t(
            `Anki Sync (${file.basename} → ${stats.deckName}): ` +
              `${stats.created} neu, ${stats.updated} aktualisiert, ${stats.deleted} gelöscht, ${stats.unchanged} unverändert.`,
            `Anki Sync (${file.basename} → ${stats.deckName}): ` +
              `${stats.created} new, ${stats.updated} updated, ${stats.deleted} deleted, ${stats.unchanged} unchanged.`
          )
        );
      }
    } catch (err) {
      if (err && (err.isAnkiConnectError || err.isConfigError)) {
        new obsidian.Notice(
          t(
            `Anki Sync fehlgeschlagen: ${err.message}`,
            `Anki sync failed: ${err.message}`
          ),
          8000
        );
      } else {
        await this.handleOfflineFallback(file, err);
      }
    } finally {
      await this.flushPendingVaultEvents();
      this.isSyncing = false;
      if (!this.isUnloaded) {
        this.updateStatusBar();
      }
    }
  }

  async syncAllNotes() {
    if (this.isMobile()) {
      new obsidian.Notice(
        t(
          "Synchronisation mit Anki ist nur am Desktop verfügbar.",
          "Anki sync is only available on desktop."
        )
      );
      return;
    }
    if (this.isSyncing) {
      new obsidian.Notice(
        t("Synchronisation läuft bereits...", "Sync is already running...")
      );
      return;
    }
    this.isSyncing = true;
    let progressMade = false;
    const pendingSet = new Set(this.settings.pendingOfflineNotes || []);
    try {
      this.updateStatusBar(t("Anki Sync läuft...", "Anki Sync running..."));
      const client = this.createAnkiClient();
      await client.ensureModels();

      await this.flushActiveEditorIfMatching();
      const markdownFiles = this.app.vault.getMarkdownFiles();
      const existingPaths = new Set(markdownFiles.map((f) => f.path));
      for (const p of pendingSet) {
        if (!existingPaths.has(p)) {
          pendingSet.delete(p);
        }
      }

      const trackedNotePaths = new Set(
        Object.keys(this.settings.internalCardState || {})
      );

      // Collect all <!--anki:ID--> references & active card hashes across the vault first so
      // moving a card between notes never triggers duplicate creation or premature deletion.
      const vaultContext = await this.collectVaultSyncContext(
        markdownFiles,
        pendingSet,
        trackedNotePaths
      );

      let totalCreated = 0;
      let totalUpdated = 0;
      let totalDeleted = 0;
      let totalUnchanged = 0;
      let scannedNotes = 0;
      const allErrors = [];
      const deferredDeletions = [];
      const ensuredDecks = new Set();

      for (let fileIdx = 0; fileIdx < markdownFiles.length; fileIdx++) {
        const file = markdownFiles[fileIdx];
        if (this.isUnloaded) break;
        if (fileIdx === 0 || fileIdx % 25 === 0) {
          this.updateStatusBar(
            t(
              `Anki Sync (${fileIdx + 1}/${markdownFiles.length})...`,
              `Anki Sync (${fileIdx + 1}/${markdownFiles.length})...`
            )
          );
        }
        let content = vaultContext.contentByPath.get(file.path);
        if (typeof content !== "string") {
          try {
            content = await this.app.vault.read(file);
          } catch (_) {
            continue;
          }
        }
        const forceThis = pendingSet.has(file.path);
        const {
          globalActiveAnkiIds,
          globalActiveCardHashes,
          otherNoteHashesByPath
        } = this.buildGlobalExclusionSets(vaultContext, file.path);

        let updatedNoteContent = content;
        let stats;
        try {
          stats = await syncNoteWithAnki({
            notePath: file.path,
            content,
            vaultName: this.app.vault.getName(),
            settings: this.settings,
            client,
            forceScan: forceThis,
            globalActiveAnkiIds,
            globalActiveCardHashes,
            otherNoteHashesByPath,
            deferredDeletions,
            ensuredDecks,
            resolveMediaBase64: (ref, path) => this.resolveMediaBase64(ref, path),
            writeUpdatedNoteContent: async (newContent) => {
              const wrote = await this.safeWriteUpdatedNoteContent(file, content, newContent);
              if (wrote) {
                updatedNoteContent = newContent;
              }
            }
          });
        } catch (noteErr) {
          if (noteErr && noteErr.isConnectionError) {
            throw noteErr;
          }
          progressMade = true;
          allErrors.push(`${file.path}: ${noteErr.message}`);
          continue;
        }

        if (!stats.skipped) {
          progressMade = true;
          scannedNotes++;
          totalCreated += stats.created;
          totalUpdated += stats.updated;
          totalDeleted += stats.deleted;
          totalUnchanged += stats.unchanged;
          allErrors.push(...stats.errors);
          this.updateStatusBar(
            t(
              `Anki Sync (${fileIdx + 1}/${markdownFiles.length})...`,
              `Anki Sync (${fileIdx + 1}/${markdownFiles.length})...`
            )
          );
          const postSynced = this.extractFileSyncContext(
            updatedNoteContent,
            file.path,
            forceThis
          );
          vaultContext.commentIdsByFile.set(file.path, postSynced.idSet);
          vaultContext.hashesByFile.set(file.path, postSynced.hashSet);
        }

        if (stats.errors.length === 0) {
          pendingSet.delete(file.path);
        }
      }

      // Clean up internalCardState (and optionally orphaned Anki cards) for deleted vault notes
      const stalePaths = Object.keys(this.settings.internalCardState || {}).filter(
        (p) => !existingPaths.has(p)
      );
      for (const stalePath of stalePaths) {
        if (this.isUnloaded) break;
        const {
          globalActiveAnkiIds,
          globalActiveCardHashes,
          otherNoteHashesByPath
        } = this.buildGlobalExclusionSets(vaultContext, stalePath);
        const delStats = await cleanupDeletedNoteState({
          notePath: stalePath,
          settings: this.settings,
          client,
          globalActiveAnkiIds,
          globalActiveCardHashes,
          otherNoteHashesByPath,
          deferredDeletions
        });
        totalDeleted += delStats.deleted;
        allErrors.push(...delStats.errors);
        progressMade = true;
      }

      if (this.isUnloaded) {
        if (progressMade) {
          this.settings.pendingOfflineNotes = Array.from(pendingSet);
          await this.saveSettings();
        }
        return;
      }

      const delResult = await this.executeDeferredDeletions(
        client,
        deferredDeletions,
        allErrors
      );
      totalDeleted += delResult.deleted;

      this.settings.pendingOfflineNotes = Array.from(pendingSet);
      await this.saveSettings();

      if (delResult.cancelled) {
        new obsidian.Notice(
          t(
            "Löschung in Anki abgebrochen – entfernte Karten bleiben in Anki erhalten.",
            "Anki deletion cancelled – removed cards remain preserved."
          ),
          6000
        );
      }

      if (allErrors.length === 0 && this.settings.autoSyncAnkiWeb) {
        try {
          await client.sync();
        } catch (syncErr) {
          new obsidian.Notice(
            t(
              `AnkiWeb-Sync fehlgeschlagen: ${syncErr.message}`,
              `AnkiWeb sync failed: ${syncErr.message}`
            ),
            6000
          );
        }
      }

      if (allErrors.length > 0) {
        new obsidian.Notice(
          t(
            `Sync abgeschlossen mit ${allErrors.length} Fehler(n): ${allErrors[0]}`,
            `Sync finished with ${allErrors.length} error(s): ${allErrors[0]}`
          ),
          8000
        );
      } else {
        new obsidian.Notice(
          t(
            `Anki Sync fertig (${scannedNotes} Notiz(en) gescannt): ` +
              `${totalCreated} neu, ${totalUpdated} aktualisiert, ${totalDeleted} gelöscht, ${totalUnchanged} unverändert.`,
            `Anki Sync complete (${scannedNotes} note(s) scanned): ` +
              `${totalCreated} new, ${totalUpdated} updated, ${totalDeleted} deleted, ${totalUnchanged} unchanged.`
          ),
          6000
        );
      }
    } catch (err) {
      if (progressMade) {
        try {
          this.settings.pendingOfflineNotes = Array.from(pendingSet);
          await this.saveSettings();
        } catch (_) {}
      }
      if (err && (err.isAnkiConnectError || err.isConfigError)) {
        new obsidian.Notice(
          t(
            `Anki Sync fehlgeschlagen: ${err.message}`,
            `Anki sync failed: ${err.message}`
          ),
          8000
        );
      } else {
        new obsidian.Notice(
          t(
            `Anki nicht erreichbar (${err.message}). Änderungen werden beim nächsten Sync übertragen.`,
            `Anki unreachable (${err.message}). Changes will be synced on the next connection.`
          ),
          7000
        );
      }
    } finally {
      await this.flushPendingVaultEvents();
      this.isSyncing = false;
      if (!this.isUnloaded) {
        this.updateStatusBar();
      }
    }
  }
}

module.exports = MyAnkiSyncPlugin;
