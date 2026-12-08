/**
 * Pure text transforms for editor keyboard commands. Each returns an `Edit`:
 * replace `value.slice(start, end)` with `text`, then select
 * `selectionStart..selectionEnd`. `main.ts` applies it as a native edit so
 * Ctrl+Z still works.
 */
export interface Edit {
  start: number;
  end: number;
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export const INDENT = '  ';

const FENCE = /^\s{0,3}(```|~~~)/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\[[ xX]\]\s+)?/;

function lineStartAt(value: string, index: number): number {
  return value.lastIndexOf('\n', index - 1) + 1;
}

function lineEndAt(value: string, index: number): number {
  const end = value.indexOf('\n', index);
  return end === -1 ? value.length : end;
}

/** Start/end of the full lines touched by a selection. */
function touchedLines(value: string, selStart: number, selEnd: number) {
  // A selection ending at the very start of a line doesn't include that line.
  const effectiveEnd =
    selEnd > selStart && value[selEnd - 1] === '\n' ? selEnd - 1 : selEnd;
  const start = lineStartAt(value, selStart);
  const end = lineEndAt(value, effectiveEnd);
  return { start, end, lines: value.slice(start, end).split('\n') };
}

/** True when the caret's line is a list item (outside fenced code). */
function onListItem(value: string, index: number): boolean {
  const lineStart = lineStartAt(value, index);
  return (
    LIST_ITEM.test(value.slice(lineStart, lineEndAt(value, index))) &&
    !insideFence(value, lineStart)
  );
}

export function indent(value: string, selStart: number, selEnd: number): Edit {
  const multiline = value.slice(selStart, selEnd).includes('\n');

  // On a list item, Tab nests the whole item rather than inserting spaces.
  if (!multiline && !onListItem(value, selStart)) {
    return {
      start: selStart,
      end: selEnd,
      text: INDENT,
      selectionStart: selStart + INDENT.length,
      selectionEnd: selStart + INDENT.length,
    };
  }

  const { start, end, lines } = touchedLines(value, selStart, selEnd);
  return {
    start,
    end,
    text: lines.map((line) => INDENT + line).join('\n'),
    selectionStart: selStart + INDENT.length,
    selectionEnd: selEnd + INDENT.length * lines.length,
  };
}

export function outdent(value: string, selStart: number, selEnd: number): Edit | null {
  const { start, end, lines } = touchedLines(value, selStart, selEnd);
  const removed = lines.map((line) => {
    if (line.startsWith('\t')) return 1;
    return line.match(/^ {1,2}/)?.[0].length ?? 0;
  });

  if (removed.every((count) => count === 0)) return null;

  const firstRemoved = removed[0] ?? 0;
  const totalRemoved = removed.reduce((sum, count) => sum + count, 0);
  return {
    start,
    end,
    text: lines.map((line, i) => line.slice(removed[i])).join('\n'),
    selectionStart: Math.max(start, selStart - firstRemoved),
    selectionEnd: Math.max(start, selEnd - totalRemoved),
  };
}

/** Wraps the selection in `marker` (e.g. `**`), or unwraps it if already wrapped. */
export function toggleWrap(
  value: string,
  selStart: number,
  selEnd: number,
  marker: string,
): Edit {
  const m = marker.length;
  const before = value.slice(selStart - m, selStart);
  const after = value.slice(selEnd, selEnd + m);

  if (selStart >= m && before === marker && after === marker) {
    return {
      start: selStart - m,
      end: selEnd + m,
      text: value.slice(selStart, selEnd),
      selectionStart: selStart - m,
      selectionEnd: selEnd - m,
    };
  }

  return {
    start: selStart,
    end: selEnd,
    text: marker + value.slice(selStart, selEnd) + marker,
    selectionStart: selStart + m,
    selectionEnd: selEnd + m,
  };
}

export function insideFence(value: string, lineStart: number): boolean {
  let open = false;
  for (const line of value.slice(0, lineStart).split('\n')) {
    if (FENCE.test(line)) open = !open;
  }
  return open;
}

/**
 * Enter inside a list item: continue the list, or end it when the item is
 * empty. Returns null when Enter should behave normally.
 */
export function continueList(value: string, selStart: number, selEnd: number): Edit | null {
  if (selStart !== selEnd) return null;

  const lineStart = lineStartAt(value, selStart);
  const line = value.slice(lineStart, lineEndAt(value, selStart));
  const match = LIST_ITEM.exec(line);
  if (!match || selStart - lineStart < match[0].length) return null;
  if (insideFence(value, lineStart)) return null;

  const [prefix, indentation = '', marker = '-', spacing = ' ', task] = match;

  // Enter on an empty item ends the list and leaves a blank line.
  if (line.slice(prefix.length).trim() === '') {
    return {
      start: lineStart,
      end: lineStart + line.length,
      text: '',
      selectionStart: lineStart,
      selectionEnd: lineStart,
    };
  }

  const ordered = /^(\d+)([.)])$/.exec(marker);
  const nextMarker = ordered ? `${Number(ordered[1]) + 1}${ordered[2]}` : marker;
  const text = `\n${indentation}${nextMarker}${spacing}${task ? '[ ] ' : ''}`;

  return {
    start: selStart,
    end: selEnd,
    text,
    selectionStart: selStart + text.length,
    selectionEnd: selStart + text.length,
  };
}

const QUOTE_PREFIX = /^(?: {0,3}>[ ]?)*/;
const TASK_ITEM = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[([ xX])\](?=\s|$)/;

/**
 * Offsets of the state character inside each task-list marker (`[ ]`/`[x]`),
 * in document order, skipping fenced code. Includes tasks in blockquotes.
 */
export function findTaskMarkers(source: string): number[] {
  const markers: number[] = [];
  let offset = 0;
  let inFence = false;

  for (const line of source.split('\n')) {
    const quote = QUOTE_PREFIX.exec(line)?.[0] ?? '';
    const body = line.slice(quote.length);

    if (FENCE.test(body)) {
      inFence = !inFence;
    } else if (!inFence) {
      const match = TASK_ITEM.exec(body);
      if (match) {
        markers.push(offset + quote.length + (match[1]?.length ?? 0) + 1);
      }
    }

    offset += line.length + 1;
  }

  return markers;
}

/**
 * Sets the `index`-th task to `checked`. Returns null unless the source has
 * exactly `expectedCount` tasks and that task is currently in the opposite
 * state, so a click can never flip the wrong line.
 */
export function setTaskChecked(
  source: string,
  index: number,
  checked: boolean,
  expectedCount: number,
): Edit | null {
  const markers = findTaskMarkers(source);
  if (markers.length !== expectedCount) return null;

  const at = markers[index];
  if (at === undefined) return null;

  const isChecked = source[at] !== ' ';
  if (isChecked === checked) return null;

  return {
    start: at,
    end: at + 1,
    text: checked ? 'x' : ' ',
    selectionStart: at + 1,
    selectionEnd: at + 1,
  };
}

// Code-editor behaviour inside fenced code blocks: auto-closing brackets and
// quotes, typing over a closer, deleting an empty pair, and smart Enter.
// Backticks are left alone so typing a closing ``` fence still works.
const PAIRS: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
  '"': '"',
  "'": "'",
};
const CLOSERS = new Set([')', ']', '}', '"', "'"]);
const WORD = /[\p{L}\p{N}_]/u;

/** True when `index` sits inside a fenced code block's body. */
function inCode(value: string, index: number): boolean {
  return insideFence(value, lineStartAt(value, index));
}

/**
 * A printable key typed inside fenced code. Returns null to let the key
 * insert normally.
 */
export function codeKey(
  value: string,
  selStart: number,
  selEnd: number,
  key: string,
): Edit | null {
  if (!inCode(value, selStart)) return null;
  const next = value[selEnd] ?? '';
  const prev = value[selStart - 1] ?? '';
  const quote = key === '"' || key === "'";

  // Typing a closer right before the same closer steps over it.
  if (selStart === selEnd && CLOSERS.has(key) && next === key) {
    return { start: selStart, end: selEnd, text: '', selectionStart: selStart + 1, selectionEnd: selStart + 1 };
  }

  const close = PAIRS[key];
  if (close === undefined) return null;

  // With a selection, wrap it and keep it selected.
  if (selStart !== selEnd) {
    const inner = value.slice(selStart, selEnd);
    return {
      start: selStart,
      end: selEnd,
      text: key + inner + close,
      selectionStart: selStart + 1,
      selectionEnd: selEnd + 1,
    };
  }

  // Only auto-close before whitespace, a closer or punctuation-free end, and
  // never a quote right after a word character (don't, it's).
  if (next !== '' && !/\s/.test(next) && !CLOSERS.has(next) && next !== ',' && next !== ';') {
    return null;
  }
  if (quote && (WORD.test(prev) || prev === key)) return null;

  return {
    start: selStart,
    end: selEnd,
    text: key + close,
    selectionStart: selStart + 1,
    selectionEnd: selStart + 1,
  };
}

/**
 * Backspace between an empty pair removes both halves: brackets and quotes
 * inside fenced code, `` ` `` and `*` in prose.
 */
export function deletePair(value: string, selStart: number, selEnd: number): Edit | null {
  if (selStart !== selEnd || selStart === 0) return null;
  const open = value[selStart - 1] ?? '';
  const pairs = inCode(value, selStart) ? PAIRS : PROSE_PAIRS;
  if (pairs[open] === undefined || value[selStart] !== pairs[open]) return null;
  return {
    start: selStart - 1,
    end: selStart + 1,
    text: '',
    selectionStart: selStart - 1,
    selectionEnd: selStart - 1,
  };
}

const PROSE_PAIRS: Readonly<Record<string, string>> = { '`': '`', '*': '*' };

/**
 * `` ` `` and `*` typed outside fenced code: auto-pair, type over the closer,
 * and grow an empty pair (`*|*` → `**|**`) for bold and double-backtick code.
 * Line-start cases stay Markdown-friendly: `* ` becomes a list item, and a
 * third marker (```` ``` ````, `***`) becomes a bare fence or rule.
 * Returns null to let the key insert normally.
 */
export function proseKey(
  value: string,
  selStart: number,
  selEnd: number,
  key: string,
): Edit | null {
  if (inCode(value, selStart)) return null;
  const lineStart = lineStartAt(value, selStart);
  const before = value.slice(lineStart, selStart);
  const after = value.slice(selEnd, lineEndAt(value, selEnd));
  const caret = (start: number, end: number, text: string, at: number): Edit => ({
    start,
    end,
    text,
    selectionStart: at,
    selectionEnd: at,
  });

  // Space in `*|*` at line start: the user is starting a bullet.
  if (key === ' ' && selStart === selEnd && /^\s*\*$/.test(before) && after.startsWith('*')) {
    return caret(selStart, selStart + 1, ' ', selStart + 1);
  }

  const close = PROSE_PAIRS[key];
  if (close === undefined) return null;

  if (selStart !== selEnd) {
    return {
      start: selStart,
      end: selEnd,
      text: key + value.slice(selStart, selEnd) + key,
      selectionStart: selStart + 1,
      selectionEnd: selEnd + 1,
    };
  }

  const prev = value[selStart - 1] ?? '';
  const next = value[selStart] ?? '';
  const run = (/(\*+|`+)$/.exec(before)?.[0] ?? '');
  // An empty pair's opener follows a space/punctuation, unlike a closer
  // being typed (`**bold*|*`).
  const beforeRun = before[before.length - run.length - 1] ?? '';
  const emptyPair =
    prev === key &&
    next === key &&
    after.startsWith(key.repeat(run.length)) &&
    !WORD.test(beforeRun);

  if (emptyPair) {
    // ``|`` + ` at line start → ```| (a fence); **|** + * → ***| (a rule).
    if (run.length === 2 && before.trim() === key.repeat(2) && after === key.repeat(2)) {
      return caret(selStart, selStart + 2, key, selStart + 1);
    }
    if (run.length >= 2) return null;
    return caret(selStart, selStart, key + key, selStart + 1);
  }

  // Step over a closer.
  if (next === key) return caret(selStart, selStart, '', selStart + 1);

  // Pair only before whitespace, punctuation or end of line, and never right
  // after a word character (2*3, snake_case*).
  if (next !== '' && !/[\s.,;:!?)\]]/.test(next)) return null;
  if (WORD.test(prev) || prev === '\\') return null;

  return caret(selStart, selStart, key + close, selStart + 1);
}

/**
 * Enter inside fenced code keeps the line's indentation; between a bracket
 * pair it opens an indented line and moves the closer below.
 */
export function codeNewline(value: string, selStart: number, selEnd: number): Edit | null {
  if (!inCode(value, selStart)) return null;
  const lineStart = lineStartAt(value, selStart);
  const indentation = /^[ \t]*/.exec(value.slice(lineStart, selStart))?.[0] ?? '';
  const open = value[selStart - 1] ?? '';
  const between = '([{'.includes(open) && open !== '' && value[selEnd] === PAIRS[open];

  if (between) {
    const inner = `\n${indentation}${INDENT}`;
    return {
      start: selStart,
      end: selEnd,
      text: `${inner}\n${indentation}`,
      selectionStart: selStart + inner.length,
      selectionEnd: selStart + inner.length,
    };
  }

  const extra = '([{'.includes(open) && open !== '' ? INDENT : '';
  const text = `\n${indentation}${extra}`;
  return {
    start: selStart,
    end: selEnd,
    text,
    selectionStart: selStart + text.length,
    selectionEnd: selStart + text.length,
  };
}
