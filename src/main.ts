import './styles/main.css';
import {
  buildDocHtml,
  buildStandaloneHtml,
  getDocumentTitle,
  slugify,
} from './lib/export';
import { SOURCE_LINE_ATTR, needsEnhancement, renderMarkdown } from './lib/markdown';
import type { ScrollMap } from './lib/scrollmap';
import { buildScrollMap, invertScrollMap, mapScroll } from './lib/scrollmap';
import { countLines, estimateSize } from './lib/stats';
import { registerSW } from 'virtual:pwa-register';
import { SAMPLE_MARKDOWN } from './data/sample';
import type { Edit } from './lib/editing';
import {
  codeKey,
  proseKey,
  codeNewline,
  continueList,
  deletePair,
  indent,
  outdent,
  setTaskChecked,
  toggleWrap,
} from './lib/editing';
import type { SlashCommand, SlashQuery } from './lib/slash';
import { applySlashCommand, filterCommands, findSlashQuery } from './lib/slash';
import { FILE_ACCEPT, checkFile, looksBinary } from './lib/files';

const DRAFT_KEY = 'md-parser-draft';
const THEME_KEY = 'md-parser-theme';
const SETTINGS_KEY = 'md-parser-settings';

type View = 'preview' | 'html';
type Layout = 'writing' | 'split' | 'cinematic';
type Theme = 'light' | 'dark';
type ThemeChoice = Theme | 'system';
type FontSize = 's' | 'm' | 'l' | 'xl';

const FONT_SIZES: readonly FontSize[] = ['s', 'm', 'l', 'xl'];

interface Settings {
  syncScroll: boolean;
  layout: Layout;
  wrap: boolean;
  outline: boolean;
  breaks: boolean;
  fontSize: FontSize;
}

const DEFAULT_SETTINGS: Settings = {
  syncScroll: true,
  layout: 'split',
  wrap: true,
  outline: false,
  breaks: true,
  fontSize: 'm',
};

function required<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) {
    throw new Error(`Missing required element: ${selector}`);
  }
  return element;
}

const editor = required<HTMLTextAreaElement>('#editor');
const slashMenu = required<HTMLUListElement>('#slash-menu');
const lineNumbers = required<HTMLElement>('#line-numbers');
const preview = required<HTMLElement>('#preview');
const htmlOutput = required<HTMLElement>('#html-output');
const htmlCode = required<HTMLElement>('#html-output code');
const stats = required<HTMLElement>('#stats');
const toastElement = required<HTMLElement>('#toast');
const dropOverlay = required<HTMLElement>('#drop-overlay');
const tabPreview = required<HTMLButtonElement>('#tab-preview');
const tabHtml = required<HTMLButtonElement>('#tab-html');
const copyButton = required<HTMLButtonElement>('#copy-html');
const openButton = required<HTMLButtonElement>('#open-file');
const fileInput = required<HTMLInputElement>('#file-input');
const sampleButton = required<HTMLButtonElement>('#load-sample');
const clearButton = required<HTMLButtonElement>('#clear');
const settingsToggle = required<HTMLButtonElement>('#settings-toggle');
const settingsPanel = required<HTMLElement>('#settings-panel');
const exportToggle = required<HTMLButtonElement>('#export-toggle');
const exportMenu = required<HTMLElement>('#export-menu');
const outlineToggle = required<HTMLButtonElement>('#outline-toggle');
const outlineSidebar = required<HTMLElement>('#outline-sidebar');
const outlineNav = required<HTMLElement>('.outline-nav');
const outlineClose = required<HTMLButtonElement>('#outline-close');
const outlineList = required<HTMLOListElement>('#outline-list');
const narrowScreen = window.matchMedia('(max-width: 900px)');

/** Toggle button + panel pairs that behave as popovers. */
const POPOVERS = [
  { button: settingsToggle, panel: settingsPanel },
  { button: exportToggle, panel: exportMenu },
];
const syncScrollToggle = required<HTMLInputElement>('#sync-scroll');
const wrapToggle = required<HTMLInputElement>('#wrap-lines');
const breaksToggle = required<HTMLInputElement>('#line-breaks');
const themeButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]'),
);
const fontSizeButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-font-size]'),
);
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const layoutInputs = Array.from(
  document.querySelectorAll<HTMLInputElement>('input[name="layout"]'),
);

let html = '';
let view: View = 'preview';
let settings = loadSettings();
let themeChoice: ThemeChoice = 'system';
let renderTimer: number | undefined;
let saveTimer: number | undefined;
let toastTimer: number | undefined;
let scrollLock: HTMLElement | null = null;
let scrollLockTimer: number | undefined;
let renderedLineCount = 0;

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable in private browsing modes.
  }
}

function loadSettings(): Settings {
  const raw = safeGet(SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_SETTINGS };

  try {
    const parsed = JSON.parse(raw) as Partial<Settings>;
    const layout: Layout =
      parsed.layout === 'writing' || parsed.layout === 'cinematic'
        ? parsed.layout
        : 'split';

    return {
      syncScroll: parsed.syncScroll !== false,
      layout,
      wrap: parsed.wrap !== false,
      outline: parsed.outline === true,
      breaks: parsed.breaks !== false,
      fontSize: FONT_SIZES.includes(parsed.fontSize as FontSize)
        ? (parsed.fontSize as FontSize)
        : 'm',
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(): void {
  safeSet(SETTINGS_KEY, JSON.stringify(settings));
}

function applySettings(persist = true): void {
  document.documentElement.dataset.layout = settings.layout;
  document.documentElement.dataset.wrap = settings.wrap ? 'on' : 'off';
  document.documentElement.dataset.fontSize = settings.fontSize;
  document.documentElement.dataset.outline = settings.outline ? 'on' : 'off';
  outlineToggle.setAttribute('aria-expanded', String(settings.outline));
  editor.wrap = settings.wrap ? 'soft' : 'off';
  syncScrollToggle.checked = settings.syncScroll;
  wrapToggle.checked = settings.wrap;
  breaksToggle.checked = settings.breaks;

  for (const input of layoutInputs) {
    input.checked = input.value === settings.layout;
  }

  for (const button of fontSizeButtons) {
    const active = button.dataset.fontSize === settings.fontSize;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }

  scrollLock = null;
  invalidateScrollMap();

  if (persist) {
    saveSettings();
  }

  if (settings.layout === 'split' && view === 'preview') {
    window.requestAnimationFrame(() => syncScroll(editor, preview));
  }

  if (settings.outline) {
    buildOutline();
  }
}

function updateStats(source: string): void {
  const trimmed = source.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const characters = source.length;
  const lines = countLines(source);
  const minutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 200));

  stats.textContent = `${words.toLocaleString()} words · ${characters.toLocaleString()} chars · ${estimateSize(source)} · ${lines.toLocaleString()} lines · ${minutes} min read`;
}

function updateLineNumbers(source = editor.value): void {
  const lines = Math.max(1, countLines(source));

  if (lines !== renderedLineCount) {
    renderedLineCount = lines;
    lineNumbers.textContent = Array.from(
      { length: lines },
      (_, index) => index + 1,
    ).join('\n');
    lineNumbers.style.setProperty('--digits', String(Math.max(2, String(lines).length)));
  }

  lineNumbers.scrollTop = editor.scrollTop;
}

const SOURCE_LINE_MARKER = new RegExp(`(<[a-zA-Z][\\w-]*) ${SOURCE_LINE_ATTR}="\\d+"`, 'g');

function render(source: string): void {
  const previewHtml = renderMarkdown(source, { sourceLines: true, breaks: settings.breaks });
  preview.innerHTML = previewHtml;
  // Copy/export get clean HTML without the scroll-sync markers.
  html = previewHtml.replace(SOURCE_LINE_MARKER, '$1');
  renderGeneration += 1;
  runEnhancements(renderGeneration);
  invalidateScrollMap();
  enableTaskCheckboxes();
  if (settings.outline) buildOutline();
  htmlCode.textContent = html || '<!-- Nothing to render yet -->';
  updateStats(source);
  updateLineNumbers(source);
}

// --- Lazy math & diagrams -------------------------------------------------

type EnhanceModule = typeof import('./lib/enhance');
let enhanceModule: EnhanceModule | null = null;
let renderGeneration = 0;

function loadEnhanceModule(): Promise<EnhanceModule> {
  return import('./lib/enhance').then((module) => (enhanceModule = module));
}

/** Content moved (math/diagrams sized in): refresh scroll sync and outline. */
function afterEnhance(generation: number): void {
  if (generation !== renderGeneration) return;
  invalidateScrollMap();
  scheduleOutlineUpdate();
  // Show the portable HTML (MathML/SVG) in the HTML tab.
  void enhanceModule?.finalizeHtml(html).then((finalHtml) => {
    if (generation === renderGeneration) htmlCode.textContent = finalHtml;
  });
}

function runEnhancements(generation: number): void {
  if (!needsEnhancement(html)) return;

  if (!enhanceModule) {
    void loadEnhanceModule().then(() => {
      if (generation === renderGeneration) runEnhancements(generation);
    });
    return;
  }

  const pending = enhanceModule.enhance(preview);
  if (pending) {
    void pending.then(() => afterEnhance(generation));
  } else {
    afterEnhance(generation);
  }
}

/** HTML for Copy HTML and exports, with math/diagrams made portable. */
async function exportableHtml(): Promise<string> {
  if (!needsEnhancement(html)) return html;
  const module = enhanceModule ?? (await loadEnhanceModule());
  return module.finalizeHtml(html);
}

/** Waits until the live preview has its math and diagrams (for printing). */
async function previewEnhanced(): Promise<void> {
  if (!needsEnhancement(html)) return;
  const module = enhanceModule ?? (await loadEnhanceModule());
  await module.enhance(preview);
}

function scheduleRender(): void {
  window.clearTimeout(renderTimer);
  renderTimer = window.setTimeout(() => render(editor.value), 60);
}

function persistDraft(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => safeSet(DRAFT_KEY, editor.value), 250);
}

interface ToastAction {
  label: string;
  run: () => void;
}

function hideToast(): void {
  window.clearTimeout(toastTimer);
  toastElement.classList.remove('is-visible', 'has-action');
}

function toast(message: string, action?: ToastAction, durationMs?: number): void {
  const text = document.createElement('span');
  text.textContent = message;
  toastElement.replaceChildren(text);
  toastElement.classList.toggle('has-action', Boolean(action));

  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      hideToast();
      action.run();
    });
    toastElement.append(button);
  }

  toastElement.classList.add('is-visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(hideToast, durationMs ?? (action ? 6000 : 2200));
}

function setView(next: View): void {
  view = next;
  const isPreview = view === 'preview';

  preview.hidden = !isPreview;
  htmlOutput.hidden = isPreview;
  tabPreview.classList.toggle('is-active', isPreview);
  tabHtml.classList.toggle('is-active', !isPreview);
  tabPreview.setAttribute('aria-selected', String(isPreview));
  tabHtml.setAttribute('aria-selected', String(!isPreview));

  scheduleOutlineUpdate();

  if (isPreview) {
    invalidateScrollMap();
    window.requestAnimationFrame(() => syncScroll(editor, preview));
  }
}

function loadThemeChoice(): ThemeChoice {
  const stored = safeGet(THEME_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

function resolveTheme(choice: ThemeChoice): Theme {
  if (choice !== 'system') return choice;
  return systemDark.matches ? 'dark' : 'light';
}

/** Applies a theme choice; only an explicit click should persist it. */
function applyTheme(choice: ThemeChoice, persist = false): void {
  themeChoice = choice;
  document.documentElement.dataset.theme = resolveTheme(choice);

  if (persist) {
    safeSet(THEME_KEY, choice);
  }

  for (const button of themeButtons) {
    const active = button.dataset.themeChoice === choice;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

// Scroll sync maps positions block by block: each rendered block knows its
// source line, so the editor and preview line up at every heading, code
// block and image, not just proportionally. The map is rebuilt lazily after
// anything that moves content (render, resize, wrap, images, <details>).
let scrollMap: ScrollMap | null = null;

function invalidateScrollMap(): void {
  scrollMap = null;
  headingEditorTops = null;
}

function paddingTop(element: HTMLElement): number {
  return parseFloat(getComputedStyle(element).paddingTop) || 0;
}

const MIRROR_STYLES = [
  'boxSizing',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'letterSpacing',
  'tabSize',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
] as const;

/** Top offset (content coordinates) of each given 0-based line in the editor. */
function editorLineTops(lines: readonly number[]): number[] {
  const style = getComputedStyle(editor);

  if (!settings.wrap) {
    const lineHeight = parseFloat(style.lineHeight) || 20;
    return lines.map((line) => paddingTop(editor) + line * lineHeight);
  }

  // Wrapped lines have no fixed height, so measure in a hidden mirror that
  // wraps exactly like the textarea, with a marker at each wanted line.
  const mirror = document.createElement('div');
  for (const name of MIRROR_STYLES) {
    mirror.style[name] = style[name];
  }
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    top: '0',
    left: '-9999px',
    width: `${editor.clientWidth}px`,
    border: '0',
  });

  const wanted = new Set(lines);
  const markers = new Map<number, HTMLElement>();
  const sourceLines = editor.value.split('\n');
  let pending = '';

  sourceLines.forEach((text, index) => {
    if (wanted.has(index)) {
      mirror.append(pending);
      pending = '';
      const marker = document.createElement('span');
      markers.set(index, marker);
      mirror.append(marker);
    }
    pending += index < sourceLines.length - 1 ? `${text}\n` : text;
  });
  mirror.append(pending);

  document.body.append(mirror);
  const tops = lines.map((line) => markers.get(line)?.offsetTop ?? 0);
  mirror.remove();
  return tops;
}

function getScrollMap(): ScrollMap {
  if (scrollMap) return scrollMap;

  const blocks = Array.from(preview.querySelectorAll<HTMLElement>(`[${SOURCE_LINE_ATTR}]`));
  const lines = blocks.map((block) => Number(block.getAttribute(SOURCE_LINE_ATTR)));
  const previewTop = preview.getBoundingClientRect().top - preview.scrollTop;
  const previewPad = paddingTop(preview);
  const editorPad = paddingTop(editor);

  // Scroll positions that put each block / its source line at the top edge.
  const previewAnchors = blocks.map(
    (block) => block.getBoundingClientRect().top - previewTop - previewPad,
  );
  const editorAnchors = editorLineTops(lines).map((top) => top - editorPad);

  scrollMap = buildScrollMap(
    editorAnchors,
    previewAnchors,
    editor.scrollHeight - editor.clientHeight,
    preview.scrollHeight - preview.clientHeight,
  );
  return scrollMap;
}

function syncScroll(source: HTMLElement, target: HTMLElement): void {
  if (!settings.syncScroll || settings.layout !== 'split' || view !== 'preview') {
    return;
  }

  if (scrollLock === target) {
    return;
  }

  scrollLock = source;

  const map = getScrollMap();
  target.scrollTop = mapScroll(
    source.scrollTop,
    source === editor ? map : invertScrollMap(map),
  );

  if (target === editor) {
    lineNumbers.scrollTop = editor.scrollTop;
  }

  window.clearTimeout(scrollLockTimer);
  scrollLockTimer = window.setTimeout(() => {
    scrollLock = null;
  }, 120);
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();

  if (!copied) {
    throw new Error('Clipboard write failed');
  }
}

function exportBaseName(): string {
  return slugify(getDocumentTitle(editor.value)) || 'markdown-export';
}

function downloadFile(filename: string, content: string, type: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');

  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportMarkdown(): void {
  downloadFile(`${exportBaseName()}.md`, editor.value, 'text/markdown;charset=utf-8');
  toast('Markdown downloaded');
}

async function exportHtml(): Promise<void> {
  const title = getDocumentTitle(editor.value);
  const body = await exportableHtml();
  downloadFile(
    `${exportBaseName()}.html`,
    buildStandaloneHtml(title, body),
    'text/html;charset=utf-8',
  );
  toast('HTML downloaded');
}

async function exportDoc(): Promise<void> {
  const title = getDocumentTitle(editor.value);
  const body = await exportableHtml();
  downloadFile(
    `${exportBaseName()}.doc`,
    `\ufeff${buildDocHtml(title, body)}`,
    'application/msword;charset=utf-8',
  );
  toast('Word document downloaded');
}

async function loadPreviewImages(timeoutMs = 3000): Promise<void> {
  const images = Array.from(preview.querySelectorAll('img'));
  if (images.length === 0) return;

  for (const image of images) {
    image.loading = 'eager';
  }

  await Promise.race([
    Promise.allSettled(images.map((image) => image.decode())),
    new Promise((resolve) => window.setTimeout(resolve, timeoutMs)),
  ]);
}

async function exportPdf(): Promise<void> {
  if (!editor.value.trim()) {
    toast('Nothing to export yet');
    return;
  }

  // The preview must hold the latest source, even mid-debounce.
  window.clearTimeout(renderTimer);
  render(editor.value);
  await previewEnhanced();
  await loadPreviewImages();

  // Browsers use document.title as the default "Save as PDF" filename.
  const appTitle = document.title;
  document.title = exportBaseName();
  window.addEventListener(
    'afterprint',
    () => {
      document.title = appTitle;
    },
    { once: true },
  );

  toast('Choose "Save as PDF" in the print dialog');
  window.print();
}

function closePopovers(): void {
  for (const { button, panel } of POPOVERS) {
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }
}

function togglePopover(button: HTMLButtonElement, panel: HTMLElement): void {
  const shouldOpen = panel.hidden;
  closePopovers();

  if (shouldOpen) {
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    // Move focus into the panel: the selected option if there is one.
    panel
      .querySelector<HTMLElement>('input:checked, button, input')
      ?.focus();
  }
}

/** Closes an open popover and returns focus to its toggle button. */
function dismissPopover(): boolean {
  const open = POPOVERS.find(({ panel }) => !panel.hidden);

  if (!open) return false;

  closePopovers();
  open.button.focus();
  return true;
}

function taskCheckboxes(): HTMLInputElement[] {
  return Array.from(preview.querySelectorAll<HTMLInputElement>('input.task-checkbox'));
}

/** Task boxes render disabled (as in exports); make them usable in the preview. */
function enableTaskCheckboxes(): void {
  for (const box of taskCheckboxes()) {
    box.disabled = false;
    const label = box.closest('li')?.textContent?.trim().slice(0, 80);
    box.setAttribute('aria-label', label ? `Task: ${label}` : 'Task');
  }
}

/** Ticks a task in the source (undoable), keeping both panes where they were. */
function toggleTask(box: HTMLInputElement): void {
  const boxes = taskCheckboxes();
  const index = boxes.indexOf(box);
  const edit = setTaskChecked(editor.value, index, box.checked, boxes.length);

  if (!edit) {
    toast("Couldn't match this checkbox to the source");
    return;
  }

  const editorScroll = editor.scrollTop;
  const previewScroll = preview.scrollTop;
  const { selectionStart, selectionEnd } = editor;

  editor.focus({ preventScroll: true });
  applyEdit(edit);
  editor.setSelectionRange(selectionStart, selectionEnd);
  editor.scrollTop = editorScroll;

  window.clearTimeout(renderTimer);
  render(editor.value);
  preview.scrollTop = previewScroll;
  // Don't let the restored editor scroll re-sync (and nudge) the preview.
  scrollLock = preview;
  window.clearTimeout(scrollLockTimer);
  scrollLockTimer = window.setTimeout(() => {
    scrollLock = null;
  }, 120);
  taskCheckboxes()[index]?.focus({ preventScroll: true });
}

function findPreviewTarget(id: string): HTMLElement | null {
  if (!id) return null;
  return preview.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
}

function previewHeadings(): HTMLHeadingElement[] {
  return Array.from(
    preview.querySelectorAll<HTMLHeadingElement>('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'),
  );
}

/** 0-based source line a rendered element came from (via its block). */
function sourceLineOf(element: HTMLElement): number | null {
  const block = element.closest<HTMLElement>(`[${SOURCE_LINE_ATTR}]`);
  return block ? Number(block.getAttribute(SOURCE_LINE_ATTR)) : null;
}

/** Lists the preview's headings in the outline sidebar. */
function buildOutline(): void {
  const headings = previewHeadings();
  const minLevel = Math.min(...headings.map((heading) => Number(heading.tagName[1])));

  outlineList.replaceChildren(
    ...headings.map((heading) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'outline-item';
      button.dataset.headingId = heading.id;
      button.style.setProperty('--depth', String(Number(heading.tagName[1]) - minLevel));
      button.textContent = heading.textContent?.trim() || 'Untitled';
      item.append(button);
      return item;
    }),
  );

  if (headings.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'outline-empty';
    empty.textContent = 'No headings yet';
    outlineList.append(empty);
  }

  outlineActiveId = null;
  updateActiveOutline();
}

function previewVisible(): boolean {
  return settings.layout !== 'writing' && view === 'preview';
}

function previewScrollsInternally(): boolean {
  return preview.scrollHeight > preview.clientHeight + 1;
}

// Editor offsets of heading lines, for tracking the current section while
// the preview is hidden. Shares invalidation with the scroll map.
let headingEditorTops: { id: string; top: number }[] | null = null;

/** Id of the heading whose section is at the top of the visible pane. */
function currentHeadingId(): string | null {
  const headings = previewHeadings();
  if (headings.length === 0) return null;

  if (previewVisible()) {
    const reference = previewScrollsInternally()
      ? preview.getBoundingClientRect().top + paddingTop(preview)
      : 0;
    let current = headings[0];
    for (const heading of headings) {
      if (heading.getBoundingClientRect().top - reference > 8) break;
      current = heading;
    }
    return current?.id ?? null;
  }

  if (!headingEditorTops) {
    const withLines = headings
      .map((heading) => ({ id: heading.id, line: sourceLineOf(heading) }))
      .filter((entry): entry is { id: string; line: number } => entry.line !== null);
    const tops = editorLineTops(withLines.map((entry) => entry.line));
    headingEditorTops = withLines.map((entry, index) => ({
      id: entry.id,
      top: (tops[index] ?? 0) - paddingTop(editor),
    }));
  }

  let current = headingEditorTops[0]?.id ?? null;
  for (const entry of headingEditorTops) {
    if (entry.top - editor.scrollTop > 4) break;
    current = entry.id;
  }
  return current;
}

let outlineActiveId: string | null = null;
let outlineFrame = 0;

/** Marks the current section in the outline and keeps it in view. */
function updateActiveOutline(): void {
  if (!settings.outline) return;

  const id = currentHeadingId();
  if (id === outlineActiveId) return;
  outlineActiveId = id;

  for (const item of outlineList.querySelectorAll<HTMLElement>('.outline-item')) {
    const active = item.dataset.headingId === id;
    if (active) {
      item.setAttribute('aria-current', 'location');
      const itemTop = item.offsetTop - outlineNav.offsetTop;
      if (itemTop < outlineNav.scrollTop || itemTop + item.offsetHeight > outlineNav.scrollTop + outlineNav.clientHeight) {
        outlineNav.scrollTop = itemTop - outlineNav.clientHeight / 3;
      }
    } else {
      item.removeAttribute('aria-current');
    }
  }
}

function scheduleOutlineUpdate(): void {
  if (!settings.outline || outlineFrame) return;
  outlineFrame = window.requestAnimationFrame(() => {
    outlineFrame = 0;
    updateActiveOutline();
  });
}

function setOutlineOpen(open: boolean): void {
  settings.outline = open;
  applySettings();
}

/**
 * Brings a heading (or any preview element) into view: in the preview when it
 * is showing (the editor follows via sync), otherwise in the editor.
 */
function revealHeading(element: HTMLElement): void {
  const line = sourceLineOf(element);

  if (settings.layout === 'writing') {
    if (line === null) return;
    const top = (editorLineTops([line])[0] ?? 0) - paddingTop(editor);
    editor.scrollTop = Math.max(0, top);
    const offset = editor.value.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0);
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(offset, offset);
    updateLineNumbers();
    scheduleOutlineUpdate();
    return;
  }

  if (view !== 'preview') setView('preview');

  const elementTop = element.getBoundingClientRect().top;

  if (previewScrollsInternally()) {
    preview.scrollTop = Math.max(
      0,
      elementTop - preview.getBoundingClientRect().top + preview.scrollTop - paddingTop(preview),
    );
  } else {
    // Stacked (narrow) layout: the page scrolls, not the preview pane.
    window.scrollTo({ top: Math.max(0, window.scrollY + elementTop - 12) });
  }

  // Without scroll sync, still bring the source into view in the editor.
  if (!settings.syncScroll && line !== null && settings.layout === 'split') {
    editor.scrollTop = (editorLineTops([line])[0] ?? 0) - paddingTop(editor);
  }

  element.classList.remove('is-target');
  void element.offsetWidth;
  element.classList.add('is-target');
  scheduleOutlineUpdate();
}

function setSource(source: string): void {
  // Replace the text as an edit (not by assigning .value) so the textarea's
  // own undo history survives and Ctrl+Z can bring the old draft back.
  editor.focus();
  editor.select();
  const edited =
    source === ''
      ? document.execCommand('delete')
      : document.execCommand('insertText', false, source);

  if (!edited || editor.value !== source) {
    editor.value = source;
  }

  editor.setSelectionRange(0, 0);
  editor.scrollTop = 0;
  window.clearTimeout(renderTimer);
  window.clearTimeout(saveTimer);
  render(source);
  safeSet(DRAFT_KEY, source);
}

/** Replaces the whole draft, offering Undo when non-empty work would be lost. */
function replaceSource(source: string, message: string): void {
  const previous = editor.value;
  if (previous === source) {
    toast(message);
    return;
  }

  setSource(source);

  if (!previous.trim()) {
    toast(message);
    return;
  }

  toast(message, {
    label: 'Undo',
    run: () => {
      setSource(previous);
      toast('Restored previous draft');
    },
  });
}

async function openFile(file: File): Promise<void> {
  const check = checkFile(file);
  if (!check.ok) {
    toast(
      check.reason === 'size'
        ? 'File is too large (2 MB maximum)'
        : `${file.name} is not a Markdown or text file`,
    );
    return;
  }

  let content: string;
  try {
    content = await file.text();
  } catch {
    toast('Could not read that file');
    return;
  }

  if (looksBinary(content)) {
    toast(`${file.name} is not a Markdown or text file`);
    return;
  }

  replaceSource(content, `Opened ${file.name}`);
}

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

function showDropOverlay(): void {
  dropOverlay.hidden = false;
}

function hideDropOverlay(): void {
  dropOverlay.hidden = true;
}

settingsToggle.addEventListener('click', (event) => {
  event.stopPropagation();
  togglePopover(settingsToggle, settingsPanel);
});

exportToggle.addEventListener('click', (event) => {
  event.stopPropagation();
  togglePopover(exportToggle, exportMenu);
});

outlineToggle.addEventListener('click', (event) => {
  event.stopPropagation();
  setOutlineOpen(!settings.outline);
  if (settings.outline && narrowScreen.matches) {
    outlineList.querySelector<HTMLElement>('.outline-item')?.focus();
  }
});

outlineClose.addEventListener('click', () => {
  setOutlineOpen(false);
  outlineToggle.focus();
});

outlineList.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const item = target.closest<HTMLButtonElement>('[data-heading-id]');
  const heading = item && findPreviewTarget(item.dataset.headingId ?? '');
  if (!heading) return;

  // On narrow screens the outline is a drawer covering the content.
  if (narrowScreen.matches) setOutlineOpen(false);
  revealHeading(heading);
});

// In-page links (`[x](#section)`, footnotes) scroll the preview instead of
// changing the app's URL. Task checkboxes edit the source.
preview.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  if (target instanceof HTMLInputElement && target.classList.contains('task-checkbox')) {
    // The box re-renders from the edited source; don't let it flip on its own.
    event.preventDefault();
    toggleTask(target);
    return;
  }

  const link = target.closest<HTMLAnchorElement>('a[href^="#"]');
  if (!link) return;

  event.preventDefault();
  const id = decodeURIComponent(link.getAttribute('href')?.slice(1) ?? '');
  const destination = findPreviewTarget(id);
  if (destination) {
    revealHeading(destination);
  } else {
    toast('Link target not found');
  }
});

document.addEventListener('click', (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest('.menu')) {
    return;
  }
  closePopovers();
});

// Tabbing out of an open popover closes that popover (only that one, so
// moving focus into another menu's freshly opened panel keeps it open).
for (const { button, panel } of POPOVERS) {
  const menu = button.closest<HTMLElement>('.menu');
  menu?.addEventListener('focusout', (event) => {
    const next = event.relatedTarget;
    if (!panel.hidden && next instanceof Node && !menu.contains(next)) {
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;

  if (dismissPopover()) {
    event.preventDefault();
  } else if (narrowScreen.matches && settings.outline) {
    event.preventDefault();
    setOutlineOpen(false);
    outlineToggle.focus();
  }
});

document.addEventListener('click', (event) => {
  const target = event.target;
  if (
    narrowScreen.matches &&
    settings.outline &&
    target instanceof Node &&
    !outlineSidebar.contains(target) &&
    !outlineToggle.contains(target)
  ) {
    setOutlineOpen(false);
  }
});

// Track the current section as either pane scrolls.
preview.addEventListener('scroll', scheduleOutlineUpdate, { passive: true });
editor.addEventListener('scroll', scheduleOutlineUpdate, { passive: true });
window.addEventListener('scroll', scheduleOutlineUpdate, { passive: true });

wrapToggle.addEventListener('change', () => {
  settings.wrap = wrapToggle.checked;
  applySettings();
  updateLineNumbers();
  toast(settings.wrap ? 'Line wrap on' : 'Line wrap off');
});

breaksToggle.addEventListener('change', () => {
  settings.breaks = breaksToggle.checked;
  applySettings();
  render(editor.value);
  toast(settings.breaks ? 'Line breaks kept' : 'Lines join into paragraphs');
});

syncScrollToggle.addEventListener('change', () => {
  settings.syncScroll = syncScrollToggle.checked;
  saveSettings();
  toast(settings.syncScroll ? 'Scroll sync enabled' : 'Scroll sync disabled');
});

for (const input of layoutInputs) {
  input.addEventListener('change', () => {
    if (!input.checked) return;
    settings.layout = input.value as Layout;
    applySettings();
    toast(
      settings.layout === 'writing'
        ? 'Writing mode'
        : settings.layout === 'cinematic'
          ? 'Cinematic mode'
          : 'Preview mode',
    );
  });
}

for (const button of fontSizeButtons) {
  button.addEventListener('click', () => {
    const size = button.dataset.fontSize as FontSize;
    if (size === settings.fontSize) return;
    settings.fontSize = size;
    applySettings();
    updateLineNumbers();
    toast(`Font size ${size.toUpperCase()}`);
  });
}

for (const button of themeButtons) {
  button.addEventListener('click', () => {
    applyTheme(button.dataset.themeChoice as ThemeChoice, true);
  });
}

systemDark.addEventListener('change', () => {
  if (themeChoice === 'system') {
    applyTheme('system');
  }
});

/** Applies an edit as a native one so it lands in the textarea's undo stack. */
function applyEdit(edit: Edit): void {
  editor.setSelectionRange(edit.start, edit.end);
  let edited = true;

  if (edit.text) {
    edited = document.execCommand('insertText', false, edit.text);
  } else if (edit.start !== edit.end) {
    edited = document.execCommand('delete');
  }

  if (!edited) {
    editor.setRangeText(edit.text, edit.start, edit.end);
    editor.dispatchEvent(new Event('input'));
  }

  editor.setSelectionRange(edit.selectionStart, edit.selectionEnd);
}

// ---- Slash command menu ------------------------------------------------

interface SlashState {
  query: SlashQuery;
  items: SlashCommand[];
  active: number;
}

let slash: SlashState | null = null;
// Escape dismisses the menu for the slash at this offset until a new one is typed.
let slashDismissedAt = -1;

/** Viewport position of the caret at `index`, via a mirror of the textarea. */
function caretRect(index: number): { left: number; top: number; height: number } {
  const style = getComputedStyle(editor);
  const mirror = document.createElement('div');
  const props = [
    'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight',
    'tabSize', 'textIndent', 'textTransform', 'whiteSpace', 'overflowWrap', 'wordBreak',
  ] as const;
  for (const prop of props) mirror.style[prop] = style[prop];
  Object.assign(mirror.style, {
    position: 'absolute',
    visibility: 'hidden',
    top: '0',
    left: '-9999px',
    overflow: 'hidden',
    borderStyle: 'solid',
  });
  // Match the textarea's content width when it shows a vertical scrollbar.
  mirror.style.width = `${editor.clientWidth + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth)}px`;

  mirror.textContent = editor.value.slice(0, index);
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  mirror.append(marker);
  document.body.append(mirror);

  const box = editor.getBoundingClientRect();
  const rect = {
    left: box.left + marker.offsetLeft - editor.scrollLeft,
    top: box.top + marker.offsetTop - editor.scrollTop,
    height: parseFloat(style.lineHeight) || marker.offsetHeight,
  };
  mirror.remove();
  return rect;
}

function closeSlashMenu(): void {
  if (!slash) return;
  slash = null;
  slashMenu.hidden = true;
  slashMenu.replaceChildren();
  editor.removeAttribute('aria-activedescendant');
  editor.setAttribute('aria-expanded', 'false');
}

function renderSlashMenu(): void {
  if (!slash) return;
  const { items, active } = slash;

  slashMenu.replaceChildren(
    ...items.map((item, i) => {
      const li = document.createElement('li');
      li.id = `slash-item-${item.id}`;
      li.className = 'slash-item';
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === active));
      const label = document.createElement('span');
      label.textContent = item.label;
      const hint = document.createElement('span');
      hint.className = 'slash-hint';
      hint.textContent = item.hint;
      li.append(label, hint);
      li.addEventListener('mousedown', (event) => event.preventDefault());
      li.addEventListener('click', () => runSlashCommand(item));
      li.addEventListener('mousemove', () => {
        if (slash && slash.active !== i) {
          slash.active = i;
          renderSlashMenu();
        }
      });
      return li;
    }),
  );

  const current = items[active];
  if (current) editor.setAttribute('aria-activedescendant', `slash-item-${current.id}`);
  slashMenu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

function positionSlashMenu(): void {
  if (!slash) return;
  const caret = caretRect(slash.query.start);
  const box = editor.getBoundingClientRect();

  // Hide when the caret scrolls out of the editor.
  if (caret.top < box.top || caret.top + caret.height > box.bottom) {
    slashMenu.style.visibility = 'hidden';
    return;
  }
  slashMenu.style.visibility = '';

  const { offsetWidth: width, offsetHeight: height } = slashMenu;
  const below = caret.top + caret.height + 4;
  const top =
    below + height > window.innerHeight - 8 && caret.top - height - 4 > 8
      ? caret.top - height - 4
      : below;
  const left = Math.max(8, Math.min(caret.left, window.innerWidth - width - 8));
  slashMenu.style.top = `${top}px`;
  slashMenu.style.left = `${left}px`;
}

/** Opens, filters or closes the menu to match what's typed at the caret. */
function updateSlashMenu(): void {
  const { value, selectionStart, selectionEnd } = editor;
  const query =
    selectionStart === selectionEnd && document.activeElement === editor
      ? findSlashQuery(value, selectionStart)
      : null;

  if (!query) slashDismissedAt = -1;
  const items = query && query.start !== slashDismissedAt
    ? filterCommands(query.query, query.lineStart)
    : [];

  if (!query || items.length === 0) {
    closeSlashMenu();
    return;
  }

  const previous = slash?.items[slash.active];
  const kept = previous ? items.indexOf(previous) : -1;
  slash = { query, items, active: slash?.query.query === query.query && kept >= 0 ? kept : 0 };
  slashMenu.hidden = false;
  editor.setAttribute('aria-expanded', 'true');
  renderSlashMenu();
  positionSlashMenu();
}

function runSlashCommand(command: SlashCommand): void {
  if (!slash) return;
  const { start } = slash.query;
  closeSlashMenu();
  applyEdit(applySlashCommand(editor.value, start, editor.selectionStart, command));
  editor.focus();
}

/** Keyboard handling while the menu is open; returns true when consumed. */
function handleSlashKey(event: KeyboardEvent): boolean {
  if (!slash || event.ctrlKey || event.metaKey || event.altKey) return false;
  const count = slash.items.length;

  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp':
      slash.active = (slash.active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      renderSlashMenu();
      return true;
    case 'Enter':
    case 'Tab': {
      const command = slash.items[slash.active];
      if (command) runSlashCommand(command);
      return true;
    }
    case 'Escape':
      slashDismissedAt = slash.query.start;
      closeSlashMenu();
      return true;
    default:
      return false;
  }
}

editor.setAttribute('aria-haspopup', 'listbox');
editor.setAttribute('aria-expanded', 'false');
editor.setAttribute('aria-controls', 'slash-menu');
editor.addEventListener('input', updateSlashMenu);
editor.addEventListener('click', updateSlashMenu);
editor.addEventListener('keyup', (event) => {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
    updateSlashMenu();
  }
});
editor.addEventListener('blur', closeSlashMenu);
editor.addEventListener('scroll', positionSlashMenu, { passive: true });
window.addEventListener('resize', positionSlashMenu);

// After Escape, the next Tab moves focus out of the editor instead of
// indenting, so keyboard users are never trapped in the textarea.
let tabReleased = false;

editor.addEventListener('keydown', (event) => {
  if (event.isComposing) return;

  if (handleSlashKey(event)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  const { value, selectionStart: start, selectionEnd: end } = editor;
  const mod = event.ctrlKey || event.metaKey;
  let edit: Edit | null = null;
  let handled = false;

  if (event.key === 'Escape') {
    tabReleased = true;
    return;
  }

  if (event.key === 'Tab' && !mod && !event.altKey) {
    if (tabReleased) {
      tabReleased = false;
      return;
    }
    edit = event.shiftKey ? outdent(value, start, end) : indent(value, start, end);
    handled = true;
  } else if (event.key === 'Enter' && !mod && !event.shiftKey && !event.altKey) {
    edit = continueList(value, start, end) ?? codeNewline(value, start, end);
    handled = edit !== null;
  } else if (event.key === 'Backspace' && !mod && !event.shiftKey && !event.altKey) {
    edit = deletePair(value, start, end);
    handled = edit !== null;
  } else if (mod && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === 'b' || key === 'i') {
      edit = toggleWrap(value, start, end, key === 'b' ? '**' : '*');
      handled = true;
    }
  } else if (mod && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'x') {
    edit = toggleWrap(value, start, end, '~~');
    handled = true;
  } else if (!mod && !event.altKey && event.key.length === 1) {
    edit = codeKey(value, start, end, event.key) ?? proseKey(value, start, end, event.key);
    handled = edit !== null;
  }

  tabReleased = false;

  if (handled) {
    event.preventDefault();
    if (edit) applyEdit(edit);
  }
});

document.addEventListener('keydown', (event) => {
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 's'
  ) {
    event.preventDefault();
    exportMarkdown();
  }
});

editor.addEventListener('input', () => {
  updateLineNumbers();
  scheduleRender();
  persistDraft();
});

editor.addEventListener(
  'scroll',
  () => {
    lineNumbers.scrollTop = editor.scrollTop;
    syncScroll(editor, preview);
  },
  { passive: true },
);
preview.addEventListener('scroll', () => syncScroll(preview, editor), { passive: true });

// Anything that changes where content sits invalidates the scroll map.
new ResizeObserver(invalidateScrollMap).observe(editor);
new ResizeObserver(invalidateScrollMap).observe(preview);
preview.addEventListener('load', invalidateScrollMap, true);
preview.addEventListener('toggle', invalidateScrollMap, true);
void document.fonts?.ready.then(invalidateScrollMap);

tabPreview.addEventListener('click', () => setView('preview'));
tabHtml.addEventListener('click', () => setView('html'));

copyButton.addEventListener('click', async () => {
  try {
    await copyText(await exportableHtml());
    toast('HTML copied to clipboard');
  } catch {
    toast('Copy failed — open the HTML tab and copy manually');
  }
});

exportMenu.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const item = target.closest<HTMLButtonElement>('[data-export]');
  if (!item) return;

  closePopovers();

  switch (item.dataset.export) {
    case 'md':
      exportMarkdown();
      break;
    case 'html':
      void exportHtml();
      break;
    case 'pdf':
      void exportPdf();
      break;
    case 'doc':
      void exportDoc();
      break;
  }
});

sampleButton.addEventListener('click', () => {
  replaceSource(SAMPLE_MARKDOWN, 'Sample loaded');
});

clearButton.addEventListener('click', () => {
  replaceSource('', 'Draft cleared');
});

window.addEventListener('dragover', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  showDropOverlay();
});

window.addEventListener('dragleave', (event) => {
  if (event.relatedTarget === null) {
    hideDropOverlay();
  }
});

window.addEventListener('drop', async (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  hideDropOverlay();

  const file = event.dataTransfer?.files[0];
  if (file) {
    await openFile(file);
  }
});

fileInput.accept = FILE_ACCEPT;

openButton.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  // Reset so picking the same file again still fires "change".
  fileInput.value = '';
  if (file) {
    await openFile(file);
  }
});

// Keep tabs in step. Theme and settings follow silently; a draft edited in
// another tab is offered (not forced) so typing here is never overwritten.
let externalDraft: string | null = null;
let externalDraftOffered = false;

function offerExternalDraft(): void {
  if (externalDraft === null || externalDraftOffered) return;
  if (document.visibilityState !== 'visible') return;
  if (externalDraft === editor.value) {
    externalDraft = null;
    return;
  }

  externalDraftOffered = true;

  toast('Draft changed in another tab', {
    label: 'Load',
    run: () => {
      if (externalDraft !== null) {
        replaceSource(externalDraft, 'Loaded draft from other tab');
      }
      externalDraft = null;
    },
  });
}

window.addEventListener('storage', (event) => {
  if (event.storageArea !== localStorage) return;

  if (event.key === THEME_KEY || event.key === null) {
    applyTheme(loadThemeChoice());
  }

  if (event.key === SETTINGS_KEY || event.key === null) {
    const breaksBefore = settings.breaks;
    settings = loadSettings();
    applySettings(false);
    updateLineNumbers();
    if (settings.breaks !== breaksBefore) render(editor.value);
  }

  if (event.key === DRAFT_KEY && event.newValue !== null) {
    externalDraft = event.newValue;
    externalDraftOffered = false;
    offerExternalDraft();
  }
});

document.addEventListener('visibilitychange', offerExternalDraft);

// Collapsed <details> would print only their summary, so expand them for the
// print (Export → PDF or Ctrl+P) and restore the reader's state afterwards.
let detailsOpenedForPrint: HTMLDetailsElement[] = [];

window.addEventListener('beforeprint', () => {
  detailsOpenedForPrint = Array.from(
    preview.querySelectorAll<HTMLDetailsElement>('details:not([open])'),
  );
  for (const details of detailsOpenedForPrint) {
    details.open = true;
  }
});

window.addEventListener('afterprint', () => {
  for (const details of detailsOpenedForPrint) {
    details.open = false;
  }
  detailsOpenedForPrint = [];
});

const initialSource = safeGet(DRAFT_KEY);
const initial = initialSource !== null ? initialSource : SAMPLE_MARKDOWN;

editor.value = initial;
// Offline support. The service worker only exists in production builds; an
// update waits for the user so a draft is never interrupted by a reload.
const updateServiceWorker = registerSW({
  onNeedRefresh() {
    toast(
      'A new version is available',
      {
        label: 'Reload',
        run: () => {
          window.clearTimeout(saveTimer);
          safeSet(DRAFT_KEY, editor.value);
          void updateServiceWorker(true);
        },
      },
      30000,
    );
  },
  onOfflineReady() {
    toast('Ready to work offline');
  },
});

// The narrow-screen outline drawer starts closed regardless of the setting.
if (narrowScreen.matches) settings.outline = false;
render(initial);
applySettings(false);
applyTheme(loadThemeChoice());
setView('preview');
