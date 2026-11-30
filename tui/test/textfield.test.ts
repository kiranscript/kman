import { describe, expect, it } from 'vitest';
import type { Key } from 'ink';
import { createElement } from 'react';
import { textWidth } from '../src/format.js';
import { editField, TextField } from '../src/ui/TextField.js';
import { tick } from './fakes.js';
import { render } from './render.js';

const key = (over: Partial<Key> = {}): Key =>
  ({ upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageDown: false, pageUp: false, home: false, end: false, return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, ...over }) as Key;

describe('editField', () => {
  it('types at the cursor and moves it on', () => {
    expect(editField({ value: 'abdef', cursor: 2 }, 'c', key())).toEqual({ value: 'abcdef', cursor: 3 });
  });

  it('moves with the arrows, Home and End, and stops at the ends', () => {
    expect(editField({ value: 'abc', cursor: 0 }, '', key({ leftArrow: true })).cursor).toBe(0);
    expect(editField({ value: 'abc', cursor: 3 }, '', key({ rightArrow: true })).cursor).toBe(3);
    expect(editField({ value: 'abc', cursor: 1 }, '', key({ home: true })).cursor).toBe(0);
    expect(editField({ value: 'abc', cursor: 1 }, '', key({ end: true })).cursor).toBe(3);
  });

  it('deletes to the left of the cursor, wherever it is', () => {
    expect(editField({ value: 'abcd', cursor: 2 }, '', key({ backspace: true }))).toEqual({ value: 'acd', cursor: 1 });
    expect(editField({ value: 'abcd', cursor: 0 }, '', key({ delete: true }))).toEqual({ value: 'abcd', cursor: 0 });
  });

  it('clears on ctrl+u, respects the limit, and cleans what is typed', () => {
    expect(editField({ value: 'abc', cursor: 1 }, 'u', key({ ctrl: true }))).toEqual({ value: '', cursor: 0 });
    expect(editField({ value: 'abc', cursor: 3 }, 'defgh', key(), 5)).toEqual({ value: 'abcde', cursor: 5 });
    expect(editField({ value: '', cursor: 0 }, 'a1b2', key(), 10, (t) => t.replace(/\D/g, ''))).toEqual({ value: '12', cursor: 2 });
  });

  it('leaves navigation keys to the caller', () => {
    expect(editField({ value: 'ab', cursor: 1 }, '', key({ tab: true }))).toEqual({ value: 'ab', cursor: 1 });
    expect(editField({ value: 'ab', cursor: 1 }, '', key({ return: true }))).toEqual({ value: 'ab', cursor: 1 });
  });
});

describe('editing beside a joined emoji', () => {
  const coder = '👩\u200d💻';

  it('moves, types and deletes by whole characters, never inside the emoji', () => {
    let state = editField({ value: '', cursor: 0 }, `${coder}A`, key());
    expect(state.cursor).toBe(2);
    state = editField(state, '', key({ leftArrow: true }));
    state = editField(state, '', key({ leftArrow: true }));
    expect(state.cursor).toBe(0);
    state = editField(state, '', key({ rightArrow: true }));
    state = editField(state, 'Z', key());
    expect(state.value).toBe(`${coder}ZA`);
    expect(state.cursor).toBe(2);
    state = editField(state, '', key({ backspace: true }));
    expect(state.value).toBe(`${coder}A`);
    state = editField({ value: coder, cursor: 1 }, '', key({ backspace: true }));
    expect(state.value).toBe('');
  });
});

describe('typing a character that joins the one before it', () => {
  it('keeps the cursor after the joined character, so the next letter lands where it is typed', () => {
    let state = editField({ value: 'aZ', cursor: 1 }, '\u0301', key());
    expect(state.value).toBe('a\u0301Z');
    expect(state.cursor).toBe(1);
    state = editField(state, 'x', key());
    expect(state.value).toBe('a\u0301xZ');
  });
});

describe('TextField', () => {
  it('keeps its width where a character with no cell is at a cut end', async () => {
    // A zero-width space and a soft hyphen, among narrow and wide characters.
    const value = 'bbbbbbbbbb\u200bccccc\u00ad界界界\u200bdd';
    // One renderer for them all: a new one for each is slow.
    const m = render(createElement(TextField, { value, cursor: 0, focused: true, width: 4 }));
    for (const width of [4, 7, 10, 11]) {
      for (let cursor = 0; cursor <= [...value].length; cursor++) {
        m.rerender(createElement(TextField, { value, cursor, focused: true, width }));
        await tick(1);
        const frame = m.lastFrame() ?? '';
        expect(frame.split('\n'), `width ${width}, cursor ${cursor}`).toHaveLength(1);
        expect(textWidth(frame), `width ${width}, cursor ${cursor}: ${frame}`).toBe(width + 2);
      }
    }
    m.unmount();
  }, 30_000);
});
