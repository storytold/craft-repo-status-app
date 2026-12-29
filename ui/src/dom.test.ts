import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { el } from './dom.ts';

test('event props only attach function listeners, never inline attributes', () => {
  const window = new Window();
  const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document });
  try {
    let clicks = 0;
    const button = el('button', { onclick: () => { clicks++; }, onfocus: 'ignored', ONBLUR: 'ignored', title: 'Keep me' });
    button.click();
    assert.equal(clicks, 1);
    assert.equal(button.getAttribute('onfocus'), null);
    assert.equal(button.getAttribute('onblur'), null);
    assert.equal(button.title, 'Keep me');
    el('button', { onClick: () => { clicks++; } }).click();
    el('button', { ONCLICK: () => { clicks++; } }).click();
    assert.equal(clicks, 3);
  } finally {
    if (document) Object.defineProperty(globalThis, 'document', document);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
