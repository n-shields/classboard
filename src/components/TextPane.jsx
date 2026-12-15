import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import useIdleCaret from "../hooks/useIdleCaret";
import NoteSyncModal from "./NoteSyncModal";
import { makePage } from "../data/pages";
import "./TextPane.css";

// One kind of rich-text pane, used for both the Board and Notes tiles (and
// any pane detached from either) — there's no functional difference between
// them, so any tab can dock into any pane.
//
// The pane owns its formatting/page controls directly: focusing it (a real
// click, not just a hover) slides a small toolbar out below the pane by default, or
// above it if the pane sits flush against the bottom of the layout
// (nothing below it to slide into) — so the toolbar never covers the
// pane's own content. It's portaled to <body> and positioned from the
// pane's live bounding rect, since the tile grid clips anything that
// overflows a tile's own box. Only small ‹ › page-nav arrows, shown when
// there's more than one page, live inside the pane itself, pinned to the
// bottom so they don't take up layout space. Dragging a multi-page pane by
// its tile's own corner grip (see TileLayout) moves just the active page,
// not the whole tab set.
const HOVER_HIDE_DELAY_MS = 250;
// The toolbar also tucks itself away after this long without input (typing,
// clicking, or moving over the toolbar), even with the pane still focused —
// the next keystroke or click in the pane brings it back.
const IDLE_HIDE_MS = 5000;
// And after this long without typing or clicking in it, the pane gives up
// focus altogether, so the board's hotkeys (which stand aside while a text
// field has focus) work again without having to click elsewhere first.
const IDLE_BLUR_MS = 10000;

// CSS's own definition of a physical unit: 96px per inch, 2.54cm per inch —
// the same ratio the browser itself uses for e.g. `width: 1cm`, regardless
// of the screen's actual DPI (which JS can't reliably read anyway).
const CSS_PX_PER_CM = 96 / 2.54;
const SCROLL_SPEED_CM_PER_SEC = 1;

export default function TextPane({
  pages, onPagesChange, periodLabel,
  kind = "Page", defaultFontSize = 24,
  allPeriodLabels = [], pageSyncMates, onTabSyncChange, onActivePageChange,
}) {
  const [activePageId, setActivePageId] = useState(pages[0]?.id ?? null);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [isBold, setIsBold] = useState(false);
  const [isItalic, setIsItalic] = useState(false);
  const [isBullet, setIsBullet] = useState(false);
  const [isNumbered, setIsNumbered] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [toolbarVisible, setToolbarVisible] = useState(false);
  const [toolbarPlacement, setToolbarPlacement] = useState("below"); // "above" | "below" | "overlay"
  const [anchorRect, setAnchorRect] = useState(null);
  const editorRef = useRef(null);
  const wrapRef = useRef(null);
  const hideTimerRef = useRef(null);
  const idleTimerRef = useRef(null);
  const toolbarRef = useRef(null);
  useIdleCaret(editorRef);

  // Keep the active tab pointed at a page that still exists (closed/merged away)
  useEffect(() => {
    if (!pages.some(p => p.id === activePageId)) setActivePageId(pages[0]?.id ?? null);
  }, [pages, activePageId]);

  // Report which page is active so the tile grid's drag handle knows which
  // one to move (see App's getTileDragPayload).
  useEffect(() => {
    if (activePageId) onActivePageChange?.(activePageId);
  }, [activePageId]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeIndex = pages.findIndex(p => p.id === activePageId);
  const activePage = activeIndex !== -1 ? pages[activeIndex] : null;
  const activeSyncMates = (activePageId && pageSyncMates?.(activePageId)) || [];
  const isScrolling = !!activePage?.scrolling;

  // Sync content on tab change; period changes remount this component via key in App
  useEffect(() => {
    if (editorRef.current) editorRef.current.innerHTML = activePage?.html ?? "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePageId]);

  // Pick up edits to this same page arriving from elsewhere — another open
  // window (they sync through localStorage + the "storage" event almost
  // instantly, see App's reload effect), or a sync'd tab in another period —
  // while never touching the DOM if this pane is the one actually being
  // typed into right now, which would yank the caret out from under the
  // person typing.
  useEffect(() => {
    const el = editorRef.current;
    if (!el || !activePage || document.activeElement === el) return;
    const html = activePage.html ?? "";
    if (el.innerHTML !== html) el.innerHTML = html;
  }, [activePage?.html]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track selection state for conditional formatting
  useEffect(() => {
    const update = () => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editorRef.current) return;
      if (!editorRef.current.contains(sel.anchorNode)) return;
      setHasSelection(!sel.isCollapsed);
      setIsBold(document.queryCommandState("bold"));
      setIsItalic(document.queryCommandState("italic"));
      setIsBullet(document.queryCommandState("insertUnorderedList"));
      setIsNumbered(document.queryCommandState("insertOrderedList"));
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, []);

  // execCommand fires a native "input" event of its own mid-operation, which
  // reaches this via onInput — a problem specifically for changeSizeForSelection,
  // which does further DOM surgery (replacing execCommand's <font> markers
  // with properly-sized spans) *after* calling execCommand. That auto-fired
  // save would persist the intermediate, not-yet-cleaned-up markup, and
  // since it lands as its own state update, it could still win out over the
  // correct explicit save that follows — set while that surgery is in
  // progress to skip the spurious intermediate one.
  const suppressAutoSaveRef = useRef(false);
  const saveContent = () => {
    if (suppressAutoSaveRef.current) return;
    if (!editorRef.current || !activePage) return;
    const html = editorRef.current.innerHTML;
    const cleaned = html === "<br>" ? "" : html;
    if (cleaned === "" && html !== "") editorRef.current.innerHTML = "";
    onPagesChange(pages.map(p => (p.id === activePageId ? { ...p, html: cleaned } : p)));
    applyMarqueeDistance();
  };

  // The marquee travels from fully off-screen right to fully off-screen
  // left — the clipping wrapper's width plus the text's own rendered width
  // (scrollWidth, free since white-space:nowrap + a content-sized box
  // already give us the unclipped width) — rather than a fixed 2x container
  // width. That fixed-distance version only worked for text shorter than
  // the pane: longer text never finished exiting before the loop reset,
  // reading as a stall/pause once it reached the left edge. Width comes
  // from the wrapper (.textpane-marquee-clip), not the editable element
  // itself — in scrolling mode the editable is content-sized (as wide as
  // its text) so it can be positioned by transform, so its own clientWidth
  // no longer means "the pane's visible width".
  const lastMarqueeMeasureRef = useRef(null);
  const applyMarqueeDistance = () => {
    const el = editorRef.current;
    if (!el || !activePage?.scrolling) return;
    const containerWidth = el.parentElement?.clientWidth ?? 0;
    const textWidth = el.scrollWidth;
    if (!containerWidth) return;
    // Reassigning animation-duration (or the --marquee-from/to it derives
    // from) while the animation is already running can make the browser
    // reset/jump its current position, even when the new values are
    // identical to what's already applied — this fires on every keystroke
    // (via saveContent) and on every ResizeObserver callback (which can
    // report spuriously, e.g. once on initial .observe()), so skip the
    // reassignment entirely unless the measured width actually changed.
    const last = lastMarqueeMeasureRef.current;
    if (last && last.containerWidth === containerWidth && last.textWidth === textWidth) return;
    lastMarqueeMeasureRef.current = { containerWidth, textWidth };
    const distancePx = containerWidth + textWidth;
    const seconds = distancePx / (CSS_PX_PER_CM * SCROLL_SPEED_CM_PER_SEC);
    el.style.setProperty("--marquee-from", `${containerWidth}px`);
    el.style.setProperty("--marquee-to", `${-textWidth}px`);
    el.style.animationDuration = `${seconds}s`;
  };

  const execFormat = (cmd, value = null) => {
    editorRef.current?.focus();
    document.execCommand(cmd, false, value);
    saveContent();
  };

  // A native color input's own click steals focus (and, in some browsers,
  // the selection) away from the contentEditable before its picker dialog
  // even opens — so the selection has to be captured up front, on mousedown,
  // and restored just before the command runs in onChange.
  const savedRangeRef = useRef(null);
  // Whether the highlight swatch's most recent pick is still in effect —
  // there's no single "current" highlight color to compare against the way
  // there is for the pane background, since a selection can span mixed
  // colors, so this just tracks "did clicking this swatch last apply a
  // color" to decide whether the *next* click should toggle it off instead
  // of opening the picker again. State (not a ref) so the swatch's own
  // +/✕ badge can reflect it.
  const [highlightApplied, setHighlightApplied] = useState(false);
  const captureSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.anchorNode)) {
      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
    }
  };
  const execBackColor = (color) => {
    editorRef.current?.focus();
    if (savedRangeRef.current) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
      savedRangeRef.current = null; // one-shot — a plain button click (no picker dialog in the way) never needs a restore, so a stale range must never linger for it to pick up
    }
    document.execCommand("hiliteColor", false, color);
    saveContent();
  };

  // A line's height and baseline come not just from its text but from its
  // block's own "strut" — an invisible zero-width character at the block's
  // font-size — so text shrunk with an inline span still sat in a line as
  // tall as the page's base size, its baseline never moving up with it.
  // Giving the block itself the size of its largest text shrinks the strut
  // to match. (A bullet/number marker follows its <li>'s font-size the same
  // way, so this keeps a resized list item's marker in step too.)
  const lineBlockFor = (editor, node) => {
    let el = node.parentElement;
    while (el && el !== editor && window.getComputedStyle(el).display.startsWith("inline")) el = el.parentElement;
    if (el && el !== editor) return el;
    // Text sitting right in the editor (its first line, before any Enter)
    // shares the editor's own strut, which is the page's base size — wrap
    // that one line in a div of its own so it can be sized separately.
    let top = node;
    while (top.parentNode !== editor) top = top.parentNode;
    const isBreak = n => n.nodeName === "BR" || (n.nodeType === Node.ELEMENT_NODE && !window.getComputedStyle(n).display.startsWith("inline"));
    let first = top;
    while (first.previousSibling && !isBreak(first.previousSibling)) first = first.previousSibling;
    let last = top;
    while (last.nextSibling && !isBreak(last.nextSibling)) last = last.nextSibling;
    const div = document.createElement("div");
    editor.insertBefore(div, first);
    let n = first;
    for (;;) {
      const next = n.nextSibling;
      div.appendChild(n);
      if (n === last) break;
      n = next;
    }
    // The div ends the line now, so the <br> that used to is redundant.
    if (div.nextSibling?.nodeName === "BR") div.nextSibling.remove();
    return div;
  };
  const fitBlockToText = (block) => {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let max = 0;
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.nodeValue.trim()) continue;
      let sized = false;
      for (let el = t.parentElement; el && el !== block; el = el.parentElement) {
        if (el.style.fontSize) { sized = true; break; }
      }
      // Text at the block's own size keeps the block (and its strut) as is.
      if (!sized) return;
      max = Math.max(max, parseFloat(window.getComputedStyle(t.parentElement).fontSize));
    }
    if (max) block.style.fontSize = `${max}px`;
  };

  const changeSizeForSelection = (factor) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    // The selection's *current* size has to be read before execCommand runs,
    // not after from the <font> marker's parent — execCommand replaces
    // (rather than nests inside) a span from a previous resize, so once
    // there's already been one, the marker's parent is back to the editor
    // itself (the page's base size), not the span's actual current size.
    // Reading it after execCommand looked fine on a selection's first-ever
    // resize (parent genuinely was the base size then) but got every resize
    // after that wrong, always computing from the base size instead of
    // wherever the previous click had actually left it.
    const sel = window.getSelection();
    let referenceNode = editor;
    if (sel.rangeCount > 0) {
      const { startContainer, startOffset } = sel.getRangeAt(0);
      if (startContainer.nodeType === Node.TEXT_NODE) {
        referenceNode = startContainer.parentElement;
      } else {
        // A "select all" range's startContainer is often the shared ancestor
        // itself (e.g. the editor div), with startOffset as a *child index*
        // rather than a text-node character offset — startContainer.parentElement
        // would just be the container's own parent, missing the actually-
        // selected child (and its font-size) entirely.
        const child = startContainer.childNodes[startOffset];
        referenceNode = child
          ? (child.nodeType === Node.TEXT_NODE ? child.parentElement : child)
          : startContainer;
      }
    }
    const currentSize = parseFloat(window.getComputedStyle(referenceNode).fontSize);
    suppressAutoSaveRef.current = true;
    document.execCommand("fontSize", false, "7");
    const newSpans = [];
    editor.querySelectorAll('font[size="7"]').forEach(el => {
      const span = document.createElement("span");
      span.style.fontSize = `${Math.max(10, Math.min(200, Math.round(currentSize * factor * 100) / 100))}px`;
      span.innerHTML = el.innerHTML;
      el.replaceWith(span);
      newSpans.push(span);
    });
    new Set(newSpans.map(span => lineBlockFor(editor, span))).forEach(fitBlockToText);
    if (newSpans.length > 0) {
      const range = document.createRange();
      range.setStartBefore(newSpans[0]);
      range.setEndAfter(newSpans[newSpans.length - 1]);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    suppressAutoSaveRef.current = false;
    saveContent();
  };

  // direction is +1 (larger) or -1 (smaller); both selected text and the
  // whole page's base size step by 5% of their current size — proportional
  // across the practical range (20px Notes text vs. 48px Board text), where
  // a flat step would feel too coarse at the small end and too fine at the
  // large end.
  //
  // Text carrying its own inline size (a selection resized earlier, or
  // pasted-in spans/list items) wouldn't follow the base size on its own —
  // a bulleted list's marker grew while its text sat still — so every
  // absolute inline size is scaled by the same ratio. Relative ones (em, %)
  // already follow their parent. Sizes keep fractional px so a step on small
  // text doesn't round back to where it started.
  const adjustFontSize = (direction) => {
    if (hasSelection) {
      changeSizeForSelection(1 + direction * 0.05);
    } else if (activePage) {
      const fontSize = Math.min(144, Math.max(10, Math.round(activePage.fontSize * (1 + direction * 0.05) * 100) / 100));
      if (fontSize === activePage.fontSize) return;
      const ratio = fontSize / activePage.fontSize;
      const editor = editorRef.current;
      let html = activePage.html;
      if (editor) {
        const sized = [...editor.querySelectorAll("[style]")]
          .filter(el => el.style.fontSize && !/(em|%)$/.test(el.style.fontSize))
          .map(el => [el, parseFloat(window.getComputedStyle(el).fontSize)]);
        if (sized.length > 0) {
          sized.forEach(([el, px]) => { el.style.fontSize = `${Math.round(px * ratio * 100) / 100}px`; });
          html = editor.innerHTML;
        }
      }
      onPagesChange(pages.map(p => (p.id === activePageId ? { ...p, fontSize, html } : p)));
    }
  };

  // The pane's own background, as opposed to execBackColor's text highlight —
  // per page, like fontSize, so switching tabs can carry its own color.
  // Text pasted in from elsewhere (Word, Slides, a web page, ...) often
  // brings its own inline background-color on the paragraphs/spans it's
  // made of, which paints right over whatever this swatch sets on the pane
  // itself — so setting (or clearing) the pane background also strips any
  // inline background pasted content is carrying, on the way in.
  const setBgColor = (color) => {
    if (!activePage) return;
    const editor = editorRef.current;
    if (editor) {
      editor.querySelectorAll("[style]").forEach(el => {
        el.style.removeProperty("background-color");
        el.style.removeProperty("background");
        if (!el.getAttribute("style")) el.removeAttribute("style");
      });
    }
    const html = editor ? (editor.innerHTML === "<br>" ? "" : editor.innerHTML) : activePage.html;
    onPagesChange(pages.map(p => (p.id === activePageId ? { ...p, bgColor: color, html } : p)));
  };
  const clearBgColor = () => setBgColor(undefined);

  // Pasted text drops any background color it brings along (a web page's or
  // document's own background, a highlight) — only what's being pasted, so
  // highlights made here stay. Also drops the <style>/<meta> blocks some
  // apps (Word) wrap their copied text in. Plain-text pastes, with no
  // colors to carry, are left to the browser.
  const handlePaste = (e) => {
    const html = e.clipboardData?.getData("text/html");
    if (!html) return;
    e.preventDefault();
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const frag = tpl.content;
    frag.querySelectorAll("style, meta, link, script, title").forEach(el => el.remove());
    frag.querySelectorAll("[bgcolor]").forEach(el => el.removeAttribute("bgcolor"));
    frag.querySelectorAll("[style]").forEach(el => {
      el.style.removeProperty("background-color");
      el.style.removeProperty("background");
      if (!el.getAttribute("style")) el.removeAttribute("style");
    });
    document.execCommand("insertHTML", false, tpl.innerHTML);
  };

  const addPage = () => {
    const page = makePage("", defaultFontSize);
    onPagesChange([...pages, page]);
    setActivePageId(page.id);
  };

  const goToPage = (delta) => {
    if (activeIndex === -1) return;
    const next = pages[activeIndex + delta];
    if (next) setActivePageId(next.id);
  };

  const toggleScrolling = () => {
    if (!activePage) return;
    onPagesChange(pages.map(p => (p.id === activePageId ? { ...p, scrolling: !p.scrolling } : p)));
  };

  // ── Floating toolbar: shows on focus (a real click into the pane, not a
  // mouse hover), slides out of whichever edge
  // has room. Portaled to <body> since the tile grid clips any child that
  // overflows its own tile — position is computed from the pane's live rect.
  // A pane spanning the layout's full height has no room on EITHER edge, so
  // that case gets its own "overlay" placement: docked to the bottom of the
  // pane itself (sliding up over its own content) instead of trying to slot
  // into a gap that doesn't exist.
  const updateAnchor = () => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const root = el.closest(".tl-root");
    const rootRect = root ? root.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const touchesTop    = rect.top - rootRect.top <= 4;
    const touchesBottom = rootRect.bottom - rect.bottom <= 4;
    setToolbarPlacement(touchesTop && touchesBottom ? "overlay" : touchesBottom ? "above" : "below");
    setAnchorRect({ left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width });
  };

  const showToolbar = () => {
    clearTimeout(hideTimerRef.current);
    updateAnchor();
    setToolbarVisible(true);
  };
  const scheduleHideToolbar = () => {
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      // A mouseleave fires (starting this timer) even mid-drag while
      // selecting text, if the drag happens to cross the pane's edge —
      // but focus never actually left the editor, so hiding here yanked
      // the toolbar away while still mid-selection. Re-check focus at
      // fire time and skip the hide if it's still within this pane; the
      // toolbar's own onMouseLeave (and the editor's real blur) will
      // still close it once the user's actually done.
      if (wrapRef.current?.contains(document.activeElement)) return;
      setToolbarVisible(false);
    }, HOVER_HIDE_DELAY_MS);
  };

  // Keep the floating toolbar aligned while visible — the pane can resize
  // (split-handle drag) or the window can resize while it's up.
  useEffect(() => {
    if (!toolbarVisible) return;
    updateAnchor();
    window.addEventListener("resize", updateAnchor);
    const ro = new ResizeObserver(updateAnchor);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => { window.removeEventListener("resize", updateAnchor); ro.disconnect(); };
  }, [toolbarVisible]);

  // Idle auto-hide (IDLE_HIDE_MS). Never while one of the toolbar's own
  // controls has focus — e.g. a color input with its native picker open,
  // which would otherwise be unmounted mid-pick — just check again later.
  const restartIdleHide = () => {
    clearTimeout(idleTimerRef.current);
    idleTimerRef.current = setTimeout(() => {
      if (toolbarRef.current?.contains(document.activeElement)) { restartIdleHide(); return; }
      setToolbarVisible(false);
    }, IDLE_HIDE_MS);
  };
  useEffect(() => {
    if (toolbarVisible) restartIdleHide();
    else clearTimeout(idleTimerRef.current);
  }, [toolbarVisible]); // eslint-disable-line react-hooks/exhaustive-deps
  // Any input in the pane counts as activity — and brings an idle-hidden
  // toolbar back, as long as the pane is still the one being edited.
  const onPaneInput = () => {
    restartIdleBlur();
    if (toolbarVisible) { restartIdleHide(); return; }
    if (wrapRef.current?.contains(document.activeElement)) showToolbar();
  };

  // Idle blur (IDLE_BLUR_MS): restarted by focusing, typing or clicking in
  // the pane or its toolbar. Not while a toolbar control has focus (e.g. a
  // color picker open) — check again later instead.
  const blurTimerRef = useRef(null);
  const restartIdleBlur = () => {
    clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => {
      const el = document.activeElement;
      if (toolbarRef.current?.contains(el)) { restartIdleBlur(); return; }
      if (el && el !== document.body && wrapRef.current?.contains(el)) el.blur();
    }, IDLE_BLUR_MS);
  };

  useEffect(() => () => { clearTimeout(hideTimerRef.current); clearTimeout(idleTimerRef.current); clearTimeout(blurTimerRef.current); }, []);

  // Recalibrate the marquee's distance/duration (see applyMarqueeDistance)
  // whenever scrolling turns on, the page changes, or the pane itself
  // resizes — saveContent already recalculates on every edit, so content
  // changes don't need to be a dependency here too.
  useEffect(() => {
    if (!isScrolling) return;
    const el = editorRef.current;
    if (!el?.parentElement) return;
    applyMarqueeDistance();
    // The clipping wrapper (not the now content-sized editable element) is
    // what reports the pane's actual visible width.
    const ro = new ResizeObserver(applyMarqueeDistance);
    ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [isScrolling, activePageId]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div
      className="textpane-wrap"
      tabIndex={-1}
      ref={wrapRef}
      onFocusCapture={() => { showToolbar(); restartIdleBlur(); }}
      onBlurCapture={scheduleHideToolbar}
      onKeyDownCapture={onPaneInput}
      onPointerDownCapture={onPaneInput}
    >
      <div className="card textpane" style={activePage?.bgColor ? { background: activePage.bgColor } : undefined}>
        <div className="card-body textpane-body">
          {activePage ? (
            // In scrolling mode this wrapper does the actual clipping and
            // stays put — text-indent used to be the whole marquee, but it
            // forces a layout recalc every frame and visibly jitters/stalls
            // under load. transform is compositor-only and smooth, but it
            // moves an element's clip region right along with it, so it
            // can't animate the same overflow:hidden box that's doing the
            // clipping — it needs a separate, stationary clipping parent
            // around a content-sized (not clipped) child instead. Outside
            // scrolling mode this is `display: contents` (see CSS), i.e.
            // invisible to layout, so normal editing is untouched by its
            // presence. Its onMouseDown re-focuses the editable child on
            // click regardless of where the (transformed, possibly moved
            // away from the click point) text currently is, and places the
            // caret at the actual click point (via caretRangeFromPoint,
            // which hit-tests the visual/painted position and so still
            // lands correctly on transformed text) rather than wherever
            // .focus() alone would leave it — otherwise a click here looked
            // like it did nothing, since the caret never moved to match.
            <div
              className={`textpane-marquee-clip${isScrolling ? " textpane-marquee-clip--active" : ""}`}
              onMouseDown={isScrolling ? e => {
                e.preventDefault();
                const editor = editorRef.current;
                if (!editor) return;
                editor.focus();
                const range = document.caretRangeFromPoint?.(e.clientX, e.clientY);
                if (range && editor.contains(range.startContainer)) {
                  const sel = window.getSelection();
                  sel.removeAllRanges();
                  sel.addRange(range);
                }
              } : undefined}
            >
              <div
                ref={editorRef}
                className={`textpane-textarea${isScrolling ? " textpane-textarea--scrolling" : ""}`}
                contentEditable
                suppressContentEditableWarning
                onInput={saveContent}
                onPaste={handlePaste}
                // A drag ending here (missing the tile's drop overlay, which
                // covers the whole slot but not always this exact target)
                // would otherwise fall through to the browser's default
                // contentEditable drop handling, which inserts the dragged
                // element's own text into the content. Suppress that; drops
                // are handled by the tile grid's drop overlay instead.
                onDragOver={e => e.preventDefault()}
                onDrop={e => e.preventDefault()}
                style={{ fontSize: `${activePage.fontSize}px` }}
                data-placeholder={`${kind}${periodLabel ? ` — ${periodLabel}` : ""}…`}
              />
            </div>
          ) : (
            <div className="textpane-empty">
              <button className="btn btn-ghost btn-sm" onClick={addPage}>+ Add a page</button>
            </div>
          )}
        </div>

        {pages.length > 1 && (
          <div className="textpane-pagenav">
            <button className="textpane-pagenav-btn" onClick={() => goToPage(-1)} disabled={activeIndex <= 0} title="Previous page">‹</button>
            <span className="textpane-pagenav-count">{activeIndex + 1}/{pages.length}</span>
            <button className="textpane-pagenav-btn" onClick={() => goToPage(1)} disabled={activeIndex === -1 || activeIndex >= pages.length - 1} title="Next page">›</button>
          </div>
        )}
      </div>

      {syncModalOpen && activePage && (
        <NoteSyncModal
          currentLabel={periodLabel}
          allLabels={allPeriodLabels}
          initialSelected={activeSyncMates}
          onSave={labels => {
            // The tab can get a new id when first synced; keep it showing.
            const newId = onTabSyncChange(activePageId, labels);
            if (newId && newId !== activePageId) setActivePageId(newId);
            setSyncModalOpen(false);
          }}
          onClose={() => setSyncModalOpen(false)}
        />
      )}

      {toolbarVisible && activePage && anchorRect && createPortal(
        <div
          className={`textpane-toolbar textpane-toolbar--${toolbarPlacement} textpane-toolbar--visible`}
          style={{
            left: anchorRect.left,
            width: anchorRect.width,
            ...(toolbarPlacement === "below" ? { top: anchorRect.bottom }
              : toolbarPlacement === "overlay" ? { bottom: window.innerHeight - anchorRect.bottom }
              : { bottom: window.innerHeight - anchorRect.top }),
          }}
          ref={toolbarRef}
          onMouseEnter={showToolbar}
          onMouseLeave={scheduleHideToolbar}
          onPointerMove={restartIdleHide}
          onPointerDown={restartIdleHide}
          onKeyDown={restartIdleHide}
        >
          <button className="btn btn-ghost btn-sm textpane-toolbar-btn" onMouseDown={e => { e.preventDefault(); adjustFontSize(1); }} title={hasSelection ? "Larger selected text" : "Larger text (5%)"}>A+</button>
          <button className="btn btn-ghost btn-sm textpane-toolbar-btn" onMouseDown={e => { e.preventDefault(); adjustFontSize(-1); }} title={hasSelection ? "Smaller selected text" : "Smaller text (5%)"}>A−</button>
          <button className={`btn btn-sm textpane-toolbar-btn ${isBold ? "btn-primary" : "btn-ghost"}`} onMouseDown={e => { e.preventDefault(); execFormat("bold"); }} title="Bold"><strong>B</strong></button>
          <button className={`btn btn-sm textpane-toolbar-btn ${isItalic ? "btn-primary" : "btn-ghost"}`} onMouseDown={e => { e.preventDefault(); execFormat("italic"); }} title="Italic"><em>I</em></button>
          <button className={`btn btn-sm textpane-toolbar-btn ${isBullet ? "btn-primary" : "btn-ghost"}`} onMouseDown={e => { e.preventDefault(); execFormat("insertUnorderedList"); }} title="Bullet list">•—</button>
          <button className={`btn btn-sm textpane-toolbar-btn ${isNumbered ? "btn-primary" : "btn-ghost"}`} onMouseDown={e => { e.preventDefault(); execFormat("insertOrderedList"); }} title="Numbered list">1.</button>
          <span className="textpane-swatch-wrap">
            <input
              type="color"
              className="textpane-toolbar-backcolor"
              defaultValue="#ffff00"
              onMouseDown={e => {
                // Second press (a color from this swatch is still applied):
                // toggle it off instead of reopening the picker — a native
                // color input only fires onChange when the committed value
                // actually differs, so re-confirming the same swatch value
                // wouldn't otherwise give us anything to detect a "press it
                // again" toggle from.
                if (highlightApplied) {
                  e.preventDefault();
                  execFormat("hiliteColor", "transparent");
                  setHighlightApplied(false);
                  return;
                }
                captureSelection();
              }}
              onChange={e => {
                execBackColor(e.target.value);
                setHighlightApplied(true);
              }}
              title={highlightApplied ? "Click to remove the highlight" : "Highlight color for selected text"}
            />
            <span className="textpane-swatch-badge" aria-hidden="true">{highlightApplied ? "✕" : "+"}</span>
          </span>
          <span className="textpane-swatch-wrap">
            <input
              type="color"
              className="textpane-toolbar-bgcolor"
              value={activePage.bgColor || "#141428"}
              onMouseDown={e => {
                if (activePage.bgColor) { e.preventDefault(); clearBgColor(); }
              }}
              onChange={e => setBgColor(e.target.value)}
              title={activePage.bgColor ? "Click to remove the pane background" : "Background color for this pane"}
            />
            <span className="textpane-swatch-badge" aria-hidden="true">{activePage.bgColor ? "✕" : "+"}</span>
          </span>
          <div className="textpane-toolbar-divider" />
          <button
            className={`btn btn-sm textpane-toolbar-btn ${activeSyncMates.length > 0 ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setSyncModalOpen(true)}
            title={activeSyncMates.length > 0 ? `This tab is synced with ${activeSyncMates.join(", ")}` : "Sync this tab with another period"}
          >∞</button>
          <div className="textpane-toolbar-divider" />
          <label className="textpane-toolbar-scrolling-toggle" title="Scroll this page's text across the pane like a ticker">
            <input type="checkbox" checked={isScrolling} onChange={toggleScrolling} />
            Scrolling message
          </label>
          <button className="btn btn-ghost btn-sm textpane-toolbar-btn textpane-toolbar-btn--end" onClick={addPage} title="Add a page">+</button>
        </div>,
        document.body,
      )}
    </div>
  );
}
