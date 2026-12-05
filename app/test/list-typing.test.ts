import { expect, test } from 'bun:test';
import { listEdit, listMarkdown } from '../src/list-typing.ts';

test('"- " or "* " at the start of a line becomes a bullet', () => {
  expect(listEdit('-', '- ')).toEqual({ text: '• ', caret: 2 });
  expect(listEdit('hi\n*', 'hi\n* ')).toEqual({ text: 'hi\n• ', caret: 5 });
  expect(listEdit('hi\n  -', 'hi\n  - ')).toEqual({ text: 'hi\n  • ', caret: 7 });
  expect(listEdit('-x', '- x')).toEqual({ text: '• x', caret: 2 });
});

test('a dash elsewhere is left alone', () => {
  expect(listEdit('a -', 'a - ')).toBeNull();
  expect(listEdit('--', '-- ')).toBeNull();
  expect(listEdit('', '- ')).toBeNull(); // pasted, not typed
});

test('a new line after a bullet starts another', () => {
  expect(listEdit('• one', '• one\n')).toEqual({ text: '• one\n• ', caret: 8 });
  expect(listEdit('  • one', '  • one\n')).toEqual({ text: '  • one\n  • ', caret: 12 });
  expect(listEdit('• one\nafter', '• one\n\nafter')).toEqual({ text: '• one\n• \nafter', caret: 8 });
  expect(listEdit('• onetwo', '• one\ntwo')).toEqual({ text: '• one\n• two', caret: 8 });
});

test('the caret tells which new line was typed', () => {
  // Enter on the empty line below a list is not a new bullet.
  expect(listEdit('• a\n\nb', '• a\n\n\nb', 5)).toBeNull();
  expect(listEdit('• a\n\nb', '• a\n\n\nb')).toEqual({ text: '• a\n• \n\nb', caret: 6 });
});

test('a new line on an empty bullet ends the list', () => {
  expect(listEdit('• one\n• ', '• one\n• \n')).toEqual({ text: '• one\n', caret: 6 });
  expect(listEdit('plain', 'plain\n')).toBeNull();
});

test('backspace after a bullet removes it', () => {
  expect(listEdit('• ', '•')).toEqual({ text: '', caret: 0 });
  expect(listEdit('a\n  • x', 'a\n  •x')).toEqual({ text: 'a\n  x', caret: 4 });
  expect(listEdit('a • ', 'a •')).toBeNull();
});

test('bullets are sent as Markdown list items', () => {
  expect(listMarkdown('this is a test\n• test 1\n  • test 2\nnot • this')).toBe('this is a test\n- test 1\n  - test 2\nnot • this');
});
