/**
 * Slash commands: typing `/` in the editor opens a menu of Markdown snippets.
 * Pure logic only; `main.ts` owns the popup.
 */
import type { Edit } from './editing';
import { insideFence } from './editing';

export interface SlashCommand {
  id: string;
  label: string;
  /** Short preview of the inserted syntax, shown in the menu. */
  hint: string;
  keywords: string[];
  /** Block snippets only appear when the slash starts a line. */
  block: boolean;
  /** Inserted as `before + selected + after`; `selected` ends up selected. */
  before: string;
  selected: string;
  after: string;
}

const cmd = (
  id: string,
  label: string,
  hint: string,
  keywords: string[],
  block: boolean,
  before: string,
  selected = '',
  after = '',
): SlashCommand => ({ id, label, hint, keywords, block, before, selected, after });

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  cmd('h1', 'Heading 1', '#', ['title', 'h1'], true, '# ', 'Heading'),
  cmd('h2', 'Heading 2', '##', ['subtitle', 'h2'], true, '## ', 'Heading'),
  cmd('h3', 'Heading 3', '###', ['h3'], true, '### ', 'Heading'),
  cmd('bullet', 'Bulleted list', '-', ['ul', 'unordered', 'list'], true, '- ', 'Item'),
  cmd('numbered', 'Numbered list', '1.', ['ol', 'ordered', 'list'], true, '1. ', 'Item'),
  cmd('task', 'Task list', '- [ ]', ['todo', 'checkbox', 'checklist'], true, '- [ ] ', 'Task'),
  cmd('quote', 'Quote', '>', ['blockquote', 'citation'], true, '> ', 'Quote'),
  cmd('code', 'Code block', '```', ['fence', 'snippet', 'pre'], true, '```', 'language', '\n\n```'),
  cmd(
    'table',
    'Table',
    '| |',
    ['grid', 'columns', 'rows'],
    true,
    '| ',
    'Column 1',
    ' | Column 2 | Column 3 |\n| --- | --- | --- |\n| Cell | Cell | Cell |\n| Cell | Cell | Cell |',
  ),
  cmd('divider', 'Divider', '---', ['hr', 'rule', 'separator', 'line'], true, '---\n'),
  cmd('math', 'Math block', '$$', ['latex', 'equation', 'katex', 'formula'], true, '$$\n', 'E = mc^2', '\n$$'),
  cmd(
    'mermaid',
    'Diagram',
    'mermaid',
    ['mermaid', 'flowchart', 'chart', 'graph'],
    true,
    '```mermaid\n',
    'flowchart LR\n  A[Start] --> B[End]',
    '\n```',
  ),
  cmd('link', 'Link', '[](url)', ['url', 'href', 'anchor'], false, '[', 'text', '](https://)'),
  cmd('image', 'Image', '![](src)', ['img', 'picture', 'photo'], false, '![', 'alt text', '](https://)'),
  cmd('bold', 'Bold', '**', ['strong'], false, '**', 'bold', '**'),
  cmd('italic', 'Italic', '*', ['emphasis', 'em'], false, '*', 'italic', '*'),
  cmd('strike', 'Strikethrough', '~~', ['strikethrough', 'del', 'delete', 'cross'], false, '~~', 'text', '~~'),
  cmd('inline-code', 'Inline code', '`', ['monospace'], false, '`', 'code', '`'),
  cmd('inline-math', 'Inline math', '$', ['latex', 'equation'], false, '$', 'x^2', '$'),
];

export interface SlashQuery {
  /** Offset of the `/`. */
  start: number;
  /** Text typed after the slash, up to the caret. */
  query: string;
  /** True when only whitespace precedes the slash on its line. */
  lineStart: boolean;
}

/**
 * The slash command being typed at `caret`, if any. The slash must start a
 * line or follow whitespace (so URLs and paths don't trigger), and it's
 * ignored inside fenced code.
 */
export function findSlashQuery(value: string, caret: number): SlashQuery | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const match = /(^|\s)\/([\w-]{0,20})$/.exec(value.slice(lineStart, caret));
  if (!match) return null;

  const start = lineStart + match.index + (match[1]?.length ?? 0);
  if (insideFence(value, lineStart)) return null;

  return {
    start,
    query: match[2] ?? '',
    lineStart: value.slice(lineStart, start).trim() === '',
  };
}

/** Commands matching `query`: label prefixes first, then other matches. */
export function filterCommands(query: string, lineStart: boolean): SlashCommand[] {
  const q = query.toLowerCase();
  const available = SLASH_COMMANDS.filter((c) => lineStart || !c.block);
  if (!q) return available;

  const score = (c: SlashCommand): number => {
    const label = c.label.toLowerCase();
    if (label.startsWith(q) || c.id.startsWith(q)) return 0;
    if (label.split(/\s+/).some((word) => word.startsWith(q))) return 1;
    if (c.keywords.some((k) => k.startsWith(q))) return 2;
    return label.includes(q) ? 3 : -1;
  };

  return available
    .map((c) => ({ c, s: score(c) }))
    .filter(({ s }) => s >= 0)
    .sort((a, b) => a.s - b.s)
    .map(({ c }) => c);
}

/**
 * Replaces the `/query` typed at `start..caret` with the command's snippet.
 * Continuation lines keep the line's indentation.
 */
export function applySlashCommand(
  value: string,
  start: number,
  caret: number,
  command: SlashCommand,
): Edit {
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const indentation = /^[ \t]*/.exec(value.slice(lineStart, start))?.[0] ?? '';
  const reindent = (text: string) => text.replace(/\n/g, `\n${indentation}`);

  const before = reindent(command.before);
  const selected = reindent(command.selected);
  const after = reindent(command.after);
  const selectionStart = start + before.length;

  return {
    start,
    end: caret,
    text: before + selected + after,
    selectionStart,
    selectionEnd: selectionStart + selected.length,
  };
}
