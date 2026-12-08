// @vitest-environment jsdom
// The route guardians open from the shared link: it shows the guardian page for the request id in
// its path, approving under keys' own recovery key, and with no key configured the page says
// approval is unavailable. The guardian page itself is covered in GuardianPage/index.test.tsx.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const REQUEST_ID = `0x${'ab'.repeat(32)}`;
let shown: { requestId: string; apiKey: string | undefined } | null = null;

vi.mock('next/navigation', () => ({ useParams: () => ({ requestId: REQUEST_ID }) }));
vi.mock('../../../../components/GuardianPage', () => ({
  GuardianPage: (props: { requestId: string; apiKey: string | undefined }) => {
    shown = props;
    return null;
  },
}));

const { default: GuardianApprovePage } = await import('./page');

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  shown = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllEnvs();
});

describe('/recover/approve/<request id>', () => {
  it("shows the guardian page for the request id in the path, under keys' own recovery key", async () => {
    vi.stubEnv('NEXT_PUBLIC_RECOVERY_API_KEY', 'keys-recovery-key');

    await act(async () => root.render(<GuardianApprovePage />));

    expect(shown).toEqual({ requestId: REQUEST_ID, apiKey: 'keys-recovery-key' });
  });

  it('hands the page no key when none is configured, so it says approval is unavailable', async () => {
    vi.stubEnv('NEXT_PUBLIC_RECOVERY_API_KEY', '');

    await act(async () => root.render(<GuardianApprovePage />));

    expect(shown).toEqual({ requestId: REQUEST_ID, apiKey: undefined });
  });
});
