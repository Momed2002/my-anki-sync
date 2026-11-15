/**
 * Obsidian Plugin Entry Point, Visual Image Occlusion Editor, Mobile/Homeserver Sync & Settings UI
 */

const obsidian = require("obsidian");
const { DEFAULT_SETTINGS } = require("./settings");
const { resolveDeckName, normalizeDeckString } = require("./deckResolver");
const {
  parseNote,
  parseOcclusionBlock,
  serializeOcclusionBlock,
  computeBlockLines,
  extractCommentIdsFromContent,
  safeDecodeURIComponent,
  INLINE_DECK_DIRECTIVE_REGEX
} = require("./parser");
const {
  AnkiConnectClient,
  buildAnkiNotePayload,
  buildAnkiMobileUrlScheme,
  syncNoteWithAnki
} = require("./ankiConnect");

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
  const items = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let fenceStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\n]*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = (fenceMatch[2] || "").trim().toLowerCase();
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        fenceLang = info;
        fenceStart = i;
        continue;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && info === "") {
        if (fenceLang === "anki-occlusion" || fenceLang === "image-occlusion") {
          const body = lines.slice(fenceStart + 1, i).join("\n");
          const parsed = parseOcclusionBlock(body);
          if (parsed && parsed.imageRef) {
            items.push({
              kind: "occlusion-block",
              imageRef: parsed.imageRef,
              startLine: fenceStart,
              endLine: i,
              occlusionData: parsed
            });
          }
        }
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceLang = "";
        fenceStart = -1;
        continue;
      }
    }

    if (inFence) continue;

    const wikiRegex = /!\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
    let wm;
    while ((wm = wikiRegex.exec(line)) !== null) {
      const ref = wm[1].trim().replace(/\\/g, "/").split("#")[0].trim();
      if (/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(ref)) {
        items.push({
          kind: "image-line",
          imageRef: ref,
          startLine: i,
          endLine: i,
          occlusionData: null
        });
      }
    }

    const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
    let mm;
    while ((mm = mdRegex.exec(line)) !== null) {
      const rawRef = mm[1].trim();
      const ref = safeDecodeURIComponent(rawRef)
        .replace(/\\/g, "/")
        .split("#")[0]
        .split("?")[0]
        .trim();
      if (/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(ref)) {
        items.push({
          kind: "image-line",
          imageRef: ref,
          startLine: i,
          endLine: i,
          occlusionData: null
        });
      }
    }
  }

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
    this.keyDownHandler = null;
    this.activeDragCleanup = null;
    this.isSaving = false;
  }

  onOpen() {
    this.modalEl.addClass("my-anki-io-modal");
    this.renderEditor();

    // Keyboard shortcuts: Delete / Backspace removes selected shapes
    this.keyDownHandler = (ev) => {
      if (
        ev.target &&
        (ev.target.tagName === "INPUT" ||
          ev.target.tagName === "TEXTAREA" ||
          ev.target.tagName === "SELECT")
      ) {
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
    this.contentEl.empty();
  }

  deleteSelectedShapes() {
    if (this.selectedIndices.size === 0) return;
    this.rects = this.rects.filter((_, idx) => !this.selectedIndices.has(idx));
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  deleteAllShapes() {
    if (this.rects.length === 0) return;
    this.rects = [];
    this.selectedIndices.clear();
    if (this.refreshUI) this.refreshUI();
  }

  renderEditor() {
    const { contentEl } = this;
    contentEl.empty();

    // Top Editor Bar (Anki-style icon toolbar + "Aufdecken" group box)
    const topbar = contentEl.createDiv({ cls: "my-anki-io-topbar" });

    // Left: Icon-only shape & delete tools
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

    // Right: Compact "Aufdecken" Box (Gleiche ID, Alle einzeln, ID Stepper)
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
        max: "99",
        title: t("ID der ausgewählten Form", "ID of selected shape")
      }
    });
    const plusIdBtn = idStepper.createEl("button", { text: "+" });

    // Resolve image in vault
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
      return;
    }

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

    const registerWindowDrag = (onMove, onUpCustom) => {
      if (this.activeDragCleanup) {
        this.activeDragCleanup();
      }
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUpWrapper);
        window.removeEventListener("pointercancel", onUpWrapper);
        this.activeDragCleanup = null;
      };
      const onUpWrapper = (upEv) => {
        cleanup();
        if (onUpCustom) onUpCustom(upEv);
      };
      this.activeDragCleanup = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUpWrapper);
      window.addEventListener("pointercancel", onUpWrapper);
    };

    const updateToolbarState = () => {
      delAllBtn.disabled = this.rects.length === 0;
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
      const clamped = Math.max(1, Math.min(99, Number(newNum) || 1));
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

    idInput.addEventListener("change", () => {
      setSelectedClozeNum(parseInt(idInput.value, 10));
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
      for (const idx of selArr) {
        if (this.rects[idx]) {
          this.rects[idx].clozeNum = targetId;
        }
      }
      this.refreshUI();
    });

    renumberBtn.addEventListener("click", () => {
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

    // Render all shapes onto overlayLayer (uniform color, prominent ID number)
    const renderShapes = () => {
      overlayLayer.empty();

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
        box.style.left = `${(r.left * 100).toFixed(2)}%`;
        box.style.top = `${(r.top * 100).toFixed(2)}%`;
        box.style.width = `${(r.width * 100).toFixed(2)}%`;
        box.style.height = `${(r.height * 100).toFixed(2)}%`;

        box.createSpan({
          cls: "my-anki-io-shape-label",
          text: String(r.clozeNum)
        });

        // 4 Resize Handles (nw, ne, sw, se)
        const handles = ["nw", "ne", "sw", "se"];
        for (const dir of handles) {
          const hEl = box.createDiv({ cls: `my-anki-io-handle ${dir}` });
          hEl.addEventListener("pointerdown", (ev) => {
            ev.stopPropagation();
            ev.preventDefault();

            const bounds = overlayLayer.getBoundingClientRect();
            if (bounds.width <= 0 || bounds.height <= 0) return;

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
              renderShapes();
            };

            registerWindowDrag(onMove, null);
          });
        }

        // Clicking & dragging the shape body
        box.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          ev.preventDefault();

          if (ev.shiftKey) {
            if (this.selectedIndices.has(idx)) {
              this.selectedIndices.delete(idx);
            } else {
              this.selectedIndices.add(idx);
            }
            this.refreshUI();
            return;
          }

          if (!this.selectedIndices.has(idx)) {
            this.selectedIndices.clear();
            this.selectedIndices.add(idx);
          }
          this.refreshUI();

          const bounds = overlayLayer.getBoundingClientRect();
          if (bounds.width <= 0 || bounds.height <= 0) return;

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
              }
            }
            renderShapes();
          };

          registerWindowDrag(onMove, null);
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
      ev.preventDefault();

      // Immediately clear selection when clicking away onto empty canvas
      if (this.selectedIndices.size > 0) {
        this.selectedIndices.clear();
        this.refreshUI();
      }

      const bounds = overlayLayer.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const startX = Math.max(0, Math.min(1, (ev.clientX - bounds.left) / bounds.width));
      const startY = Math.max(0, Math.min(1, (ev.clientY - bounds.top) / bounds.height));

      const maxExistingNum = this.rects.reduce(
        (max, item) => Math.max(max, item.clozeNum || 0),
        0
      );

      let newShape = null;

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
        } else {
          newShape.left = Math.min(startX, curX);
          newShape.top = Math.min(startY, curY);
          newShape.width = w;
          newShape.height = h;
        }
        renderShapes();
      };

      const onUp = () => {
        if (newShape && (newShape.width < 0.015 || newShape.height < 0.015)) {
          this.rects.pop();
          this.selectedIndices.clear();
        }
        this.refreshUI();
      };

      registerWindowDrag(onMove, onUp);
    });

    imgEl.addEventListener("load", () => {
      this.refreshUI();
    });
    this.refreshUI();

    // Clean Footer: subtle hint on left, only "Abbrechen" & "Speichern" on right
    const footer = contentEl.createDiv({ cls: "my-anki-io-footer" });
    footer.createDiv({
      cls: "my-anki-io-hint",
      text: t("Shift + Klick = Mehrere auswählen", "Shift + Click = Select multiple")
    });

    const btnGroup = footer.createDiv({ cls: "my-anki-io-tools-left" });
    const cancelBtn = btnGroup.createEl("button", { text: t("Abbrechen", "Cancel") });
    cancelBtn.addEventListener("click", () => this.close());

    const saveBtn = btnGroup.createEl("button", {
      text: t("Speichern", "Save"),
      cls: "mod-cta"
    });
    saveBtn.addEventListener("click", async () => {
      await this.saveOcclusionToNote(false);
    });
  }

  async saveOcclusionToNote(triggerSync = false) {
    if (this.isSaving) return;
    this.isSaving = true;
    try {
      const content = await this.app.vault.read(this.file);
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.replace(/\r\n/g, "\n").split("\n");

      const currentItems = findImagesAndOcclusionsInNote(content);
      const sameKindAndRef = currentItems.filter(
        (it) => it.kind === this.currentItem.kind && it.imageRef === this.currentItem.imageRef
      );
      sameKindAndRef.sort(
        (a, b) =>
          Math.abs(a.startLine - this.currentItem.startLine) -
          Math.abs(b.startLine - this.currentItem.startLine)
      );
      const matchedItem =
        sameKindAndRef[0] ||
        currentItems.find((it) => it.imageRef === this.imageRef);

      if (!matchedItem) {
        new obsidian.Notice(
          t(
            "Zielbild oder Occlusion-Block wurde in der Notiz nicht mehr gefunden. Speichern abgebrochen, um Datenverlust zu vermeiden.",
            "Target image or occlusion block was no longer found in the note. Save aborted to prevent data loss."
          ),
          7000
        );
        return;
      }

      this.currentItem = matchedItem;
      const start = matchedItem.startLine;
      const end = matchedItem.endLine;

      if (this.rects.length === 0) {
        if (matchedItem.kind === "occlusion-block") {
          // Revert occlusion block back to normal image embed if all shapes were deleted
          let removeCount = end - start + 1;
          if (
            end + 1 < lines.length &&
            /^\s*<!--\s*anki:\d+\s*-->\s*$/i.test(lines[end + 1])
          ) {
            removeCount++;
          }
          lines.splice(start, removeCount, `![[${this.imageRef}]]`);
          await this.app.vault.modify(this.file, lines.join(lineEnding));
          new obsidian.Notice(
            t(
              "Alle Formen gelöscht – zurück zum normalen Bild umgewandelt.",
              "All shapes deleted – reverted to standard image."
            )
          );
          this.close();
          return;
        }
        new obsidian.Notice(
          t(
            "Bitte ziehe mindestens ein Rechteck oder eine Ellipse auf dem Bild auf.",
            "Please draw at least one rectangle or ellipse on the image."
          )
        );
        return;
      }

      const blockText = serializeOcclusionBlock({
        imageRef: this.imageRef,
        header: this.header,
        extra: this.extra,
        mode: this.mode,
        rects: this.rects
      });

      lines.splice(start, end - start + 1, ...blockText.split("\n"));
      await this.app.vault.modify(this.file, lines.join(lineEnding));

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
    } finally {
      this.isSaving = false;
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
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", {
      text: t("Anki-Deck / Kategorie festlegen", "Set Anki Deck / Category")
    });

    new obsidian.Setting(contentEl)
      .setName(t("Ziel-Deck", "Target Deck"))
      .setDesc(
        t(
          "Trenne Unterdecks mit '/' oder '::' (z. B. Verteilte-Systeme 1 / Systemmodelle)",
          "Separate subdecks with '/' or '::' (e.g. Distributed Systems 1 / System Models)"
        )
      )
      .addText((text) => {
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
        setTimeout(() => text.inputEl.focus(), 50);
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
              this.saveDeckToNote();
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

      const content = await this.app.vault.read(this.file);
      const lineEnding = content.includes("\r\n") ? "\r\n" : "\n";
      const lines = content.replace(/\r\n/g, "\n").split("\n");
      let updated = false;

      let frontmatterEnd = -1;
      if (lines.length > 0 && lines[0].trim() === "---") {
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
            lines[i] = `deck: ${normalized}`;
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
        const insertIdx = frontmatterEnd >= 0 ? frontmatterEnd + 1 : 0;
        if (lines[insertIdx] && lines[insertIdx].trim().startsWith("#")) {
          lines.splice(insertIdx + 1, 0, `deck: ${normalized}`);
        } else {
          lines.splice(insertIdx, 0, `deck: ${normalized}`);
        }
      }

      await this.app.vault.modify(this.file, lines.join(lineEnding));
      new obsidian.Notice(
        t(`Deck gesetzt auf: ${normalized}`, `Deck set to: ${normalized}`)
      );
      this.close();
    } finally {
      this.isSaving = false;
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

/**
 * Modal that previews all recognized flashcards and the target Anki deck for a note.
 */
class CardPreviewModal extends obsidian.Modal {
  constructor(app, plugin, file, parsedResult) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.parsedResult = parsedResult;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h3", {
      text: t(`Vorschau: ${this.file.basename}`, `Preview: ${this.file.basename}`)
    });

    const infoBox = contentEl.createDiv({ cls: "my-anki-preview-box" });
    const deckLine = infoBox.createEl("div");
    deckLine.createSpan({ text: t("Anki-Deck: ", "Anki Deck: ") });
    deckLine.createSpan({
      text: this.parsedResult.deckName,
      cls: "my-anki-deck-badge"
    });

    infoBox.createEl("div", {
      text: t(
        `${this.parsedResult.cards.length} Karte(n) erkannt`,
        `${this.parsedResult.cards.length} card(s) detected`
      )
    });

    if (this.parsedResult.cards.length === 0) {
      contentEl.createEl("p", {
        text: t(
          "Keine Karteikarten in dieser Notiz gefunden.",
          "No flashcards found in this note."
        )
      });
      return;
    }

    const listContainer = contentEl.createDiv();
    for (let i = 0; i < this.parsedResult.cards.length; i++) {
      const card = this.parsedResult.cards[i];
      const cardBox = listContainer.createDiv({ cls: "my-anki-modal-card" });

      const header = cardBox.createDiv({ cls: "my-anki-modal-card-header" });
      header.createSpan({
        text: `#${i + 1} ${card.type.toUpperCase()}`,
        cls: "my-anki-type-badge"
      });
      header.createSpan({
        text: `Deck: ${card.deckName}`
      });

      const frontDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
      frontDiv.createEl("strong", {
        text:
          card.type === "cloze"
            ? "Cloze: "
            : card.type === "occlusion"
            ? t("Bildverdeckung: ", "Image Occlusion: ")
            : t("Frage: ", "Question: ")
      });
      frontDiv.createSpan({ text: card.front });

      if (card.type !== "cloze" && card.back) {
        const backDiv = cardBox.createDiv({ cls: "my-anki-modal-field" });
        backDiv.createEl("strong", { text: t("Antwort / Info: ", "Answer / Info: ") });
        backDiv.createSpan({ text: card.back });
      }
    }

    const btnRow = contentEl.createDiv({ cls: "my-anki-io-footer" });
    const syncBtn = btnRow.createEl("button", {
      text: t("Jetzt synchronisieren", "Sync now"),
      cls: "mod-cta"
    });
    syncBtn.addEventListener("click", async () => {
      this.close();
      await this.plugin.syncSingleNote(this.file, true);
    });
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

    containerEl.createEl("h2", {
      text: t("My Anki Sync – Einstellungen", "My Anki Sync – Settings")
    });

    // =========================================================================
    // 1. DECKS & NOTIZ-AUSWAHL
    // =========================================================================
    containerEl.createEl("div", {
      text: t("1. Decks & Notiz-Auswahl", "1. Decks & Note Selection"),
      cls: "my-anki-settings-header"
    });

    const isFolderMode =
      this.plugin.settings.deckMode === "folder" ||
      Boolean(this.plugin.settings.folderBasedDecks);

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
            this.plugin.settings.folderBasedDecks = value === "folder";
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
            .onChange(async (value) => {
              this.plugin.settings.stopFolderNames = value
                .split(/[,;\n]/)
                .map((s) => s.trim())
                .filter(Boolean);
              await this.plugin.saveSettings();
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
            .onChange(async (value) => {
              const num = parseInt(value, 10);
              this.plugin.settings.maxFolderDepth =
                !isNaN(num) && num >= 0 ? num : 0;
              await this.plugin.saveSettings();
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
          .onChange(async (value) => {
            this.plugin.settings.defaultDeck = value.trim() || "Standard";
            await this.plugin.saveSettings();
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
            .onChange(async (value) => {
              this.plugin.settings.flashcardTags = value
                .split(/[,;\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((s) => (s.startsWith("#") ? s : `#${s}`));
              await this.plugin.saveSettings();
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
          .onChange(async (value) => {
            this.plugin.settings.singleLineSeparator = value || "::";
            await this.plugin.saveSettings();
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
          .onChange(async (value) => {
            this.plugin.settings.singleLineReversedSeparator = value || ":::";
            await this.plugin.saveSettings();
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
          .onChange(async (value) => {
            this.plugin.settings.multilineSeparator = value.trim() || "?";
            await this.plugin.saveSettings();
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
          .onChange(async (value) => {
            this.plugin.settings.multilineReversedSeparator =
              value.trim() || "??";
            await this.plugin.saveSettings();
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
          "Wandelt **Wort** oder **1;;Wort;;Hinweis** in eine Lücke um",
          "Converts **word** or **1;;word;;hint** into a cloze deletion"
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

    // =========================================================================
    // 5. ANKICONNECT-VERBINDUNG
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
          .onChange(async (value) => {
            const clean = value.trim() || "http://127.0.0.1:8765";
            this.plugin.settings.ankiConnectUrl = clean;
            this.plugin.settings.mobileServerIp =
              clean === "http://127.0.0.1:8765" || clean === "127.0.0.1:8765" || clean === "127.0.0.1"
                ? ""
                : clean;
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText(t("Verbindung testen", "Test connection"))
          .setCta()
          .onClick(async () => {
            await this.plugin.testConnection();
          })
      );
  }
}

/**
 * Main Obsidian Plugin Class
 */
class MyAnkiSyncPlugin extends obsidian.Plugin {
  async onload() {
    this.isSyncing = false;
    this.lastContextMenuImage = null;
    this.lastContextMenuOnOcclusionTime = 0;
    this.origMenuShowAtMouseEvent = null;
    this.origMenuShowAtPosition = null;
    await this.loadSettings();

    // Ribbon Icon: Sync all flashcards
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

    // Status Bar Item
    this.statusBarItem = this.addStatusBarItem();
    this.updateStatusBar();

    // Register Live Renderer for `~~~anki-occlusion` blocks in Obsidian
    this.registerMarkdownCodeBlockProcessor(
      "anki-occlusion",
      (source, el, ctx) => {
        this.renderOcclusionBlockInNote(source, el, ctx);
      }
    );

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

        this.lastContextMenuImage = {
          file: activeFile,
          imageRef: clickedImageRef,
          preferKind: "image-line",
          timestamp: Date.now(),
          handled: false
        };
      },
      true
    );

    // Ensure Obsidian's built-in image Menu also receives our item even if file-menu/editor-menu is skipped
    if (obsidian.Menu && obsidian.Menu.prototype) {
      const plugin = this;
      this.origMenuShowAtMouseEvent = obsidian.Menu.prototype.showAtMouseEvent;
      this.origMenuShowAtPosition = obsidian.Menu.prototype.showAtPosition;

      const injectImageOcclusionIntoMenu = (menuInstance) => {
        try {
          const recentCtx = plugin.getRecentContextMenuImage();
          if (
            recentCtx &&
            !recentCtx.handled &&
            menuInstance &&
            !menuInstance._myAnkiIoAdded
          ) {
            menuInstance._myAnkiIoAdded = true;
            recentCtx.handled = true;
            plugin.addImageOcclusionMenuItem(menuInstance, recentCtx.file, {
              imageRef: recentCtx.imageRef,
              preferKind: recentCtx.preferKind
            });
          }
        } catch (_) {}
      };

      const wrapMenuShow = (origFn) =>
        function (...args) {
          injectImageOcclusionIntoMenu(this);
          plugin.promoteImageOcclusionMenuItem(this);
          const result = origFn.apply(this, args);
          plugin.moveImageOcclusionMenuItemDomToTop(this);
          return result;
        };

      if (typeof this.origMenuShowAtMouseEvent === "function") {
        obsidian.Menu.prototype.showAtMouseEvent = wrapMenuShow(
          this.origMenuShowAtMouseEvent
        );
      }

      if (typeof this.origMenuShowAtPosition === "function") {
        obsidian.Menu.prototype.showAtPosition = wrapMenuShow(
          this.origMenuShowAtPosition
        );
      }
    }

    // Bubble-phase fallback ONLY when neither file-menu/editor-menu nor Obsidian handled the click
    this.registerDomEvent(document, "contextmenu", (ev) => {
      const recentCtx = this.getRecentContextMenuImage();
      if (!recentCtx || recentCtx.handled || ev.defaultPrevented) return;

      recentCtx.handled = true;
      ev.preventDefault();
      ev.stopPropagation();

      const menu = new obsidian.Menu();
      menu._myAnkiIoAdded = true;
      this.addImageOcclusionMenuItem(menu, recentCtx.file, {
        imageRef: recentCtx.imageRef,
        preferKind: recentCtx.preferKind
      });
      menu.showAtMouseEvent(ev);
    });

    // Migrate internalCardState & pendingOfflineNotes when a note or folder is renamed or moved
    this.registerEvent(
      this.app.vault.on("rename", async (file, oldPath) => {
        if (!file || !oldPath) return;
        let changed = false;

        const isFolder =
          (obsidian.TFolder && file instanceof obsidian.TFolder) ||
          (typeof file.extension === "undefined" && Array.isArray(file.children));

        if (isFolder) {
          const oldPrefix = oldPath.endsWith("/") ? oldPath : `${oldPath}/`;
          const newPrefix = file.path.endsWith("/") ? file.path : `${file.path}/`;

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
            this.settings.pendingOfflineNotes = this.settings.pendingOfflineNotes.map(
              (p) => {
                if (p.startsWith(oldPrefix)) {
                  changed = true;
                  return newPrefix + p.slice(oldPrefix.length);
                }
                return p;
              }
            );
          }
        } else if (file.extension === "md") {
          if (
            this.settings.internalCardState &&
            this.settings.internalCardState[oldPath]
          ) {
            this.settings.internalCardState[file.path] =
              this.settings.internalCardState[oldPath];
            delete this.settings.internalCardState[oldPath];
            changed = true;
          }
          if (Array.isArray(this.settings.pendingOfflineNotes)) {
            const idx = this.settings.pendingOfflineNotes.indexOf(oldPath);
            if (idx !== -1) {
              this.settings.pendingOfflineNotes[idx] = file.path;
              changed = true;
            }
          }
        }

        if (changed) {
          await this.saveSettings();
        }
      })
    );

    // Prune stale offline queue paths when notes or folders are deleted
    this.registerEvent(
      this.app.vault.on("delete", async (file) => {
        if (!file || !Array.isArray(this.settings.pendingOfflineNotes)) return;
        const deletedPath = file.path;
        let changed = false;
        const nextPending = this.settings.pendingOfflineNotes.filter((p) => {
          if (p === deletedPath || p.startsWith(`${deletedPath}/`)) {
            changed = true;
            return false;
          }
          return true;
        });
        if (changed) {
          this.settings.pendingOfflineNotes = nextPending;
          await this.saveSettings();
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
          /^(png|jpe?g|gif|webp|svg|bmp)$/i.test(ext) ||
          /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(file.name || "");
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
          preferKind: recentCtx?.preferKind || "image-line"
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
          !isOcclusionImageLine &&
          (/!\[\[[^\]]+\]\]/.test(lineText) || /!\[[^\]]*\]\([^)]+\)/.test(lineText));
        const recentCtx = this.getRecentContextMenuImage(view.file.path);

        if (!isOnOcclusionCard && (recentCtx || hasImageOnLine) && !menu._myAnkiIoAdded) {
          menu._myAnkiIoAdded = true;
          if (recentCtx) {
            recentCtx.handled = true;
            this.addImageOcclusionMenuItem(menu, view.file, {
              imageRef: recentCtx.imageRef,
              preferKind: recentCtx.preferKind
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
      })
    );

    // Commands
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
      id: "test-ankiconnect-connection",
      name: t("AnkiConnect-Verbindung testen", "Test AnkiConnect connection"),
      callback: async () => {
        await this.testConnection();
      }
    });

    // Settings Tab
    this.addSettingTab(new MyAnkiSettingTab(this.app, this));
  }

  onunload() {
    if (this.origMenuShowAtMouseEvent && obsidian.Menu && obsidian.Menu.prototype) {
      obsidian.Menu.prototype.showAtMouseEvent = this.origMenuShowAtMouseEvent;
      this.origMenuShowAtMouseEvent = null;
    }
    if (this.origMenuShowAtPosition && obsidian.Menu && obsidian.Menu.prototype) {
      obsidian.Menu.prototype.showAtPosition = this.origMenuShowAtPosition;
      this.origMenuShowAtPosition = null;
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

  async loadSettings() {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded || {});
    if (!this.settings.internalCardState) {
      this.settings.internalCardState = {};
    }
    if (!Array.isArray(this.settings.pendingOfflineNotes)) {
      this.settings.pendingOfflineNotes = [];
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.updateStatusBar();
  }

  createAnkiClient() {
    return new AnkiConnectClient(
      this.settings,
      async (url, bodyStr) => {
        const timeoutMs = 15000;
        let timerId = null;
        const timeoutPromise = new Promise((_, reject) => {
          timerId = setTimeout(() => {
            reject(
              new Error(
                t(
                  "Zeitüberschreitung nach 15 Sekunden",
                  "Request timed out after 15 seconds"
                )
              )
            );
          }, timeoutMs);
        });

        try {
          const response = await Promise.race([
            obsidian.requestUrl({
              url,
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: bodyStr
            }),
            timeoutPromise
          ]);
          return response.json;
        } finally {
          if (timerId !== null) clearTimeout(timerId);
        }
      },
      this.isMobile()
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
    let allRevealed = false;

    const toggleBtn = btnGroup.createEl("button", {
      text: t("Alle aufdecken / verdecken", "Reveal / hide all")
    });
    const editBtn = btnGroup.createEl("button", {
      text: t("Bearbeiten", "Edit"),
      cls: "mod-cta"
    });

    editBtn.addEventListener("click", async () => {
      const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
      if (file) {
        const sectionInfo = ctx.getSectionInfo ? ctx.getSectionInfo(el) : null;
        if (sectionInfo && typeof sectionInfo.lineStart === "number") {
          await this.openImageOcclusionAtLine(file, sectionInfo.lineStart);
        } else {
          await this.openImageOcclusionForImageRef(file, parsed.imageRef);
        }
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
      allRevealed = !allRevealed;
      for (const b of allBoxEls) {
        b.toggleClass("is-revealed", allRevealed);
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
   * Ensure the plugin's Image Occlusion MenuItem is ordered at the top of the menu.
   */
  promoteImageOcclusionMenuItem(menu) {
    const item = menu?._myAnkiIoItem;
    if (!item) return;

    try {
      if (typeof item.setSection === "function") {
        item.setSection("my-anki-top");
      } else {
        item.section = "my-anki-top";
      }

      if (Array.isArray(menu.sections)) {
        const sIdx = menu.sections.indexOf("my-anki-top");
        if (sIdx > 0) {
          menu.sections.splice(sIdx, 1);
          menu.sections.unshift("my-anki-top");
        } else if (sIdx === -1) {
          menu.sections.unshift("my-anki-top");
        }
      }

      if (Array.isArray(menu.items)) {
        const iIdx = menu.items.indexOf(item);
        if (iIdx > 0) {
          menu.items.splice(iIdx, 1);
          menu.items.unshift(item);
        }
      }
    } catch (_) {}
  }

  /**
   * Ensure the rendered DOM element of the Image Occlusion item sits first in its menu container.
   */
  moveImageOcclusionMenuItemDomToTop(menu) {
    try {
      const itemEl = menu?._myAnkiIoItem?.dom;
      const parentEl = itemEl?.parentElement;
      if (itemEl && parentEl && parentEl.firstElementChild !== itemEl) {
        const prevEl = itemEl.previousElementSibling;
        parentEl.insertBefore(itemEl, parentEl.firstElementChild);
        if (
          prevEl &&
          prevEl.classList?.contains("menu-separator") &&
          !prevEl.nextElementSibling
        ) {
          prevEl.remove();
        }
      }
    } catch (_) {}
  }

  /**
   * Prepend the Image Occlusion action item to an Obsidian Menu instance.
   */
  addImageOcclusionMenuItem(menu, file, { imageRef = null, preferKind = "image-line", cursorLine = null } = {}) {
    menu.addItem((item) => {
      menu._myAnkiIoItem = item;
      item
        .setTitle(t("Image Occlusion erstellen", "Create Image Occlusion"))
        .setIcon("image")
        .onClick(() => {
          if (imageRef) {
            this.openImageOcclusionForImageRef(file, imageRef, preferKind);
          } else if (typeof cursorLine === "number") {
            this.openImageOcclusionAtLine(file, cursorLine);
          }
        });
    });
    this.promoteImageOcclusionMenuItem(menu);
  }

  /**
   * Open the Image Occlusion Editor directly for the right-clicked image in `file`.
   */
  async openImageOcclusionForImageRef(file, clickedImageRef, preferKind = "image-line") {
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

    const targetItem =
      matching.find((it) => it.kind === preferKind) ||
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

    new ImageOcclusionModal(this.app, this, file, targetItem).open();
  }

  /**
   * Open the Image Occlusion Editor for the image or block at `lineNumber`.
   */
  async openImageOcclusionAtLine(file, lineNumber) {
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

    new ImageOcclusionModal(this.app, this, file, targetItem).open();
  }

  async testConnection() {
    try {
      const client = this.createAnkiClient();
      const ver = await client.version();
      await client.ensureModels();
      new obsidian.Notice(
        t(
          `Verbunden mit ${client.getEndpointUrl()} (AnkiConnect v${ver}). Alle Notiztypen bereit!`,
          `Connected to ${client.getEndpointUrl()} (AnkiConnect v${ver}). All note types ready!`
        )
      );
    } catch (err) {
      new obsidian.Notice(
        t(`AnkiConnect Fehler: ${err.message}`, `AnkiConnect error: ${err.message}`),
        8000
      );
    }
  }

  async openSetDeckModal(file) {
    const content = await this.app.vault.read(file);
    const parsed = parseNote(content, file.path, this.settings, {
      forceScan: true
    });
    let ankiDecks = [];
    try {
      const client = this.createAnkiClient();
      ankiDecks = (await client.deckNames()) || [];
    } catch (_) {}
    new SetDeckModal(
      this.app,
      this,
      file,
      parsed.deckName,
      ankiDecks
    ).open();
  }

  async previewActiveNote(file) {
    const content = await this.app.vault.read(file);
    const parsed = parseNote(content, file.path, this.settings, {
      forceScan: true
    });
    const eligibilityCheck = parseNote(content, file.path, this.settings, {
      forceScan: false
    });
    parsed.eligible = eligibilityCheck.eligible;
    new CardPreviewModal(this.app, this, file, parsed).open();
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

    let targetFile = this.app.metadataCache.getFirstLinkpathDest(
      cleanRef,
      sourceNotePath
    );

    if (!targetFile) {
      const noteDir = sourceNotePath.includes("/")
        ? sourceNotePath.slice(0, sourceNotePath.lastIndexOf("/"))
        : "";
      const refBasenameLower = cleanRef.split("/").pop().toLowerCase();

      const candidatePaths = new Set(
        [
          cleanRef,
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

  async handleMobileOrOfflineFallback(file, err) {
    if (
      this.settings.syncTarget === "ankimobile" &&
      !this.settings.mobileServerIp
    ) {
      const content = await this.app.vault.read(file);
      const parsed = parseNote(content, file.path, this.settings, {
        forceScan: true
      });
      if (parsed.cards.length > 0) {
        const firstPayload = buildAnkiNotePayload(
          parsed.cards[0],
          parsed.noteTags,
          this.app.vault.getName(),
          file.path,
          this.settings
        );
        const url = buildAnkiMobileUrlScheme(firstPayload, this.settings);
        window.open(url);
        new obsidian.Notice(
          t(
            `Übergebe Karte an AnkiMobile App (${parsed.deckName})...`,
            `Sending card to AnkiMobile app (${parsed.deckName})...`
          )
        );
        return;
      }
    }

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

  async safeWriteUpdatedNoteContent(file, expectedOriginalContent, newContent) {
    if (typeof this.app.vault.process === "function") {
      await this.app.vault.process(file, (latestContent) => {
        if (latestContent !== expectedOriginalContent) {
          console.warn(
            `[my-anki-sync] Skipped updating ${file.path} because it changed during sync.`
          );
          return latestContent;
        }
        return newContent;
      });
      return;
    }
    const currentContent = await this.app.vault.read(file);
    if (currentContent === expectedOriginalContent) {
      await this.app.vault.modify(file, newContent);
    } else {
      console.warn(
        `[my-anki-sync] Skipped updating ${file.path} because it changed during sync.`
      );
    }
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

  async collectVaultSyncContext(markdownFiles = null, pendingSet = null) {
    const files = markdownFiles || this.app.vault.getMarkdownFiles();
    const commentIdsByFile = new Map();
    const hashesByFile = new Map();

    for (const mdFile of files) {
      const raw = await this.app.vault.read(mdFile);
      const forceThis = Boolean(pendingSet && pendingSet.has(mdFile.path));
      const { idSet, hashSet } = this.extractFileSyncContext(raw, mdFile.path, forceThis);
      commentIdsByFile.set(mdFile.path, idSet);
      hashesByFile.set(mdFile.path, hashSet);
    }

    return { commentIdsByFile, hashesByFile };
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

      const pendingSet = new Set(this.settings.pendingOfflineNotes || []);
      const otherFiles = this.app.vault
        .getMarkdownFiles()
        .filter((f) => f.path !== file.path);
      const vaultContext = await this.collectVaultSyncContext(otherFiles, pendingSet);
      const {
        globalActiveAnkiIds,
        globalActiveCardHashes,
        otherNoteHashesByPath
      } = this.buildGlobalExclusionSets(vaultContext, file.path);

      const content = await this.app.vault.read(file);
      const stats = await syncNoteWithAnki({
        notePath: file.path,
        content,
        vaultName: this.app.vault.getName(),
        settings: this.settings,
        client,
        forceScan: forceScan || pendingSet.has(file.path),
        globalActiveAnkiIds,
        globalActiveCardHashes,
        otherNoteHashesByPath,
        resolveMediaBase64: (ref, path) => this.resolveMediaBase64(ref, path),
        writeUpdatedNoteContent: async (newContent) => {
          await this.safeWriteUpdatedNoteContent(file, content, newContent);
        }
      });

      if (stats.errors.length === 0) {
        this.settings.pendingOfflineNotes = (
          this.settings.pendingOfflineNotes || []
        ).filter((p) => p !== file.path);
      }

      await this.saveSettings();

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
      await this.handleMobileOrOfflineFallback(file, err);
    } finally {
      this.isSyncing = false;
      this.updateStatusBar();
    }
  }

  async syncAllNotes() {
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

      const markdownFiles = this.app.vault.getMarkdownFiles();
      const existingPaths = new Set(markdownFiles.map((f) => f.path));
      for (const p of pendingSet) {
        if (!existingPaths.has(p)) {
          pendingSet.delete(p);
        }
      }

      // Collect all <!--anki:ID--> references & active card hashes across the vault first so
      // moving a card between notes never triggers duplicate creation or premature deletion.
      const vaultContext = await this.collectVaultSyncContext(markdownFiles, pendingSet);

      let totalCreated = 0;
      let totalUpdated = 0;
      let totalDeleted = 0;
      let totalUnchanged = 0;
      let scannedNotes = 0;
      const allErrors = [];

      for (const file of markdownFiles) {
        const content = await this.app.vault.read(file);
        const forceThis = pendingSet.has(file.path);
        const {
          globalActiveAnkiIds,
          globalActiveCardHashes,
          otherNoteHashesByPath
        } = this.buildGlobalExclusionSets(vaultContext, file.path);

        let updatedNoteContent = content;
        const stats = await syncNoteWithAnki({
          notePath: file.path,
          content,
          vaultName: this.app.vault.getName(),
          settings: this.settings,
          client,
          forceScan: forceThis,
          globalActiveAnkiIds,
          globalActiveCardHashes,
          otherNoteHashesByPath,
          resolveMediaBase64: (ref, path) => this.resolveMediaBase64(ref, path),
          writeUpdatedNoteContent: async (newContent) => {
            updatedNoteContent = newContent;
            await this.safeWriteUpdatedNoteContent(file, content, newContent);
          }
        });

        if (!stats.skipped) {
          progressMade = true;
          scannedNotes++;
          totalCreated += stats.created;
          totalUpdated += stats.updated;
          totalDeleted += stats.deleted;
          totalUnchanged += stats.unchanged;
          allErrors.push(...stats.errors);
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

      this.settings.pendingOfflineNotes = Array.from(pendingSet);
      await this.saveSettings();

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
      new obsidian.Notice(
        t(
          `Anki nicht erreichbar (${err.message}). Auf dem Tablet erstellte Karten werden beim nächsten erreichbaren Sync automatisch übertragen.`,
          `Anki unreachable (${err.message}). Cards created offline will be synced automatically on next connection.`
        ),
        7000
      );
    } finally {
      this.isSyncing = false;
      this.updateStatusBar();
    }
  }
}

module.exports = MyAnkiSyncPlugin;
