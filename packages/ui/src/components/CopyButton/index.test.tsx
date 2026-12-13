// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { CopyButton } from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

async function click(writeText: () => Promise<void>) {
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(createElement(CopyButton, { value: '0xabc' })));
  await act(async () => container.querySelector('button')?.click());
  return container.textContent;
}

describe('CopyButton', () => {
  it('Given the clipboard accepts the text, When clicked, Then it announces the copy', async () => {
    expect(await click(() => Promise.resolve())).toBe('Copied');
  });

  it('Given the clipboard refuses the text, When clicked, Then it does not announce a copy', async () => {
    expect(await click(() => Promise.reject(new Error('denied')))).toBe('');
  });
});
