// @vitest-environment jsdom
// The frame every recovery screen shares: the content scrolls under a pinned footer, and the wheel
// scrolls it by hand, since a Radix modal eats the wheel events of a nested container. Also the
// screen's title with the line under it, and the Back button.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RecoveryBackButton, RecoveryScreen, RecoveryScreenTitle } from './RecoveryScreen';

let container: HTMLDivElement;
let root: Root;

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

/** The scrolling part of the screen: the element that holds the content. */
const content = () => container.querySelector('[data-testid="content"]')?.parentElement as HTMLDivElement;

/** Gives the scrolling part a height and the height of what it holds, which jsdom has no layout for. */
function measure(el: HTMLElement, { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
}

function wheel(el: HTMLElement, deltaY: number): WheelEvent {
  const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RecoveryScreen', () => {
  it('shows the content and the footer under it', async () => {
    await render(
      <RecoveryScreen footer={<button type="button">Done</button>}>
        <p data-testid="content">The request</p>
      </RecoveryScreen>
    );

    expect(container.textContent).toBe('The requestDone');
    const footer = container.querySelector('button')?.parentElement as HTMLElement;
    expect(footer.className).toContain('border-t');
  });

  it('draws no hairline over the footer when asked not to', async () => {
    await render(
      <RecoveryScreen footer={<button type="button">Continue</button>} footerBorder={false}>
        <p data-testid="content">Find your account</p>
      </RecoveryScreen>
    );

    const footer = container.querySelector('button')?.parentElement as HTMLElement;
    expect(footer.className).not.toContain('border-t');
  });

  it('has no footer when none is given', async () => {
    await render(
      <RecoveryScreen>
        <p data-testid="content">Only content</p>
      </RecoveryScreen>
    );

    expect(content().nextElementSibling).toBeNull();
  });

  it('adds the classes it is given to the scrolling content', async () => {
    await render(
      <RecoveryScreen className="pt-10">
        <p data-testid="content">You’re back in.</p>
      </RecoveryScreen>
    );

    expect(content().className).toContain('pt-10');
  });

  it('scrolls the content by the wheel’s distance when it is taller than the screen, and keeps the wheel', async () => {
    await render(
      <RecoveryScreen>
        <p data-testid="content">A long list of networks</p>
      </RecoveryScreen>
    );
    const scroller = content();
    measure(scroller, { scrollHeight: 900, clientHeight: 300 });

    const event = wheel(scroller, 120);

    expect(scroller.scrollTop).toBe(120);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves the wheel alone when the content fits', async () => {
    await render(
      <RecoveryScreen>
        <p data-testid="content">A short line</p>
      </RecoveryScreen>
    );
    const scroller = content();
    measure(scroller, { scrollHeight: 300, clientHeight: 300 });

    const event = wheel(scroller, 120);

    expect(scroller.scrollTop).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });

  it('stops handling the wheel once the screen is gone', async () => {
    await render(
      <RecoveryScreen>
        <p data-testid="content">A long list of networks</p>
      </RecoveryScreen>
    );
    const scroller = content();
    measure(scroller, { scrollHeight: 900, clientHeight: 300 });
    act(() => root.unmount());

    const event = wheel(scroller, 120);

    expect(scroller.scrollTop).toBe(0);
    expect(event.defaultPrevented).toBe(false);
    root = createRoot(container);
  });
});

describe('RecoveryScreenTitle', () => {
  it('shows the title as a heading and the line under it', async () => {
    await render(<RecoveryScreenTitle title="Waiting period.">Your guardians approved.</RecoveryScreenTitle>);

    expect(container.querySelector('h2')?.textContent).toBe('Waiting period.');
    expect(container.querySelector('p')?.textContent).toBe('Your guardians approved.');
  });

  it('shows no line when it has none', async () => {
    await render(<RecoveryScreenTitle title="Paused." />);

    expect(container.querySelector('h2')?.textContent).toBe('Paused.');
    expect(container.querySelector('p')).toBeNull();
  });
});

describe('RecoveryBackButton', () => {
  it('goes back when pressed', async () => {
    const onClick = vi.fn();
    await render(<RecoveryBackButton onClick={onClick} />);
    const button = container.querySelector('button') as HTMLButtonElement;

    expect(button.textContent).toBe('Back');
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('does nothing while it is disabled', async () => {
    const onClick = vi.fn();
    await render(<RecoveryBackButton onClick={onClick} disabled />);
    const button = container.querySelector('button') as HTMLButtonElement;

    await act(async () => button.click());
    expect(button.disabled).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
  });
});
