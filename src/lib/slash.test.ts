import { describe, expect, it } from 'vitest';
import { SLASH_COMMANDS, applySlashCommand, filterCommands, findSlashQuery } from './slash';

const command = (id: string) => {
  const found = SLASH_COMMANDS.find((c) => c.id === id);
  if (!found) throw new Error(id);
  return found;
};

describe('findSlashQuery', () => {
  it('finds a slash at the start of a line', () => {
    const value = 'Intro\n/tab';
    expect(findSlashQuery(value, value.length)).toEqual({ start: 6, query: 'tab', lineStart: true });
  });

  it('finds a slash after whitespace mid-line', () => {
    const value = 'See /li';
    expect(findSlashQuery(value, value.length)).toEqual({ start: 4, query: 'li', lineStart: false });
  });

  it('treats indentation as line start', () => {
    expect(findSlashQuery('  /', 3)?.lineStart).toBe(true);
  });

  it('ignores slashes inside words, paths and URLs', () => {
    expect(findSlashQuery('a/b', 3)).toBeNull();
    expect(findSlashQuery('https://x', 9)).toBeNull();
  });

  it('closes once a space is typed', () => {
    expect(findSlashQuery('/table ', 7)).toBeNull();
  });

  it('ignores slashes inside fenced code', () => {
    const value = '```\n/tab';
    expect(findSlashQuery(value, value.length)).toBeNull();
  });
});

describe('filterCommands', () => {
  it('offers only inline commands mid-line', () => {
    expect(filterCommands('', false).every((c) => !c.block)).toBe(true);
    expect(filterCommands('tab', false)).toEqual([]);
  });

  it('ranks label prefixes first and matches keywords', () => {
    expect(filterCommands('tab', true)[0]?.id).toBe('table');
    expect(filterCommands('hr', true).map((c) => c.id)).toContain('divider');
    expect(filterCommands('zzz', true)).toEqual([]);
  });
});

describe('applySlashCommand', () => {
  it('replaces the query and selects the placeholder', () => {
    const value = '/h2';
    const edit = applySlashCommand(value, 0, 3, command('h2'));
    expect(edit).toMatchObject({ start: 0, end: 3, text: '## Heading' });
    expect(edit.text.slice(edit.selectionStart, edit.selectionEnd)).toBe('Heading');
  });

  it('keeps indentation on continuation lines', () => {
    const value = '  /code';
    const edit = applySlashCommand(value, 2, value.length, command('code'));
    expect(edit.text).toBe('```language\n  \n  ```');
  });

  it('places the caret after snippets with nothing to select', () => {
    const edit = applySlashCommand('/div', 0, 4, command('divider'));
    expect(edit.text).toBe('---\n');
    expect(edit.selectionStart).toBe(4);
    expect(edit.selectionEnd).toBe(4);
  });
});
