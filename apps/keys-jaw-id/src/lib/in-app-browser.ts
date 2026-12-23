/** Mobile apps whose built-in browser blocks passkeys, by what they add to the user agent. */
const IN_APP = /FBAN|FBAV|FB_IAB|Instagram|Telegram|Twitter|\bLine\/|; wv\)/;

export const isInAppBrowser = (userAgent: string) => IN_APP.test(userAgent);

export type Phone = 'ios' | 'android';

/** Undefined on a computer. iPadOS says it is a Mac, told apart only by its touch points. */
export function phoneOf(userAgent: string, touchPoints: number): Phone | undefined {
  if (/iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1)) return 'ios';
  return /Android/.test(userAgent) ? 'android' : undefined;
}

/**
 * An address that opens `link` in Safari or Chrome from inside another app, fragment included. Apple does not
 * document `x-safari-`, so a page that offers this also offers the link to copy.
 */
export function browserLink(link: string, phone: Phone | undefined): string | undefined {
  if (phone === 'ios') return `x-safari-${link}`;
  if (phone !== 'android') return undefined;
  const { protocol, href } = new URL(link);
  return `intent:${href.slice(protocol.length)}#Intent;scheme=${protocol.slice(0, -1)};package=com.android.chrome;end`;
}

/**
 * Some apps, ChatGPT on iPhone among them, close the page and open its link again as the passkey sheet comes up, so
 * no page is left to hear the answer. Their user agent is plain Safari's. What gives them away is the link loading
 * again while its own passkey prompt never settled, so each prompt leaves a note here until it does.
 */
const NOTE_KEY = 'passkey-prompt';
/** The app opens the link again at once. The rest is for a slow network. */
export const CUT_OFF_WITHIN_MS = 5_000;
/** How long a cut off prompt is remembered, as the sheet stays up until the owner is done with it. */
export const REMEMBERED_MS = 10 * 60_000;
/** How long a page being closed gets to let go of its prompt. */
const CLOSING_MS = 1_000;
const CLOSING_POLL_MS = 100;

/** `link` is the path and query, never the key in the fragment. */
type Note = { id: string; link: string; at: number; cut?: true };

/**
 * Notes each passkey prompt this page starts on `link` until it settles, and holds a lock for as long, which the
 * browser drops when the page closes. Returns a function that stops it.
 */
export function watchPasskeyPrompts(credentials: CredentialsContainer, link: string, now = Date.now): () => void {
  const { get, create } = credentials;
  const noted =
    <A extends unknown[], R>(prompt: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const note = { id: crypto.randomUUID(), link, at: now() };
      write(note);
      const release = hold(note.id);
      try {
        // Nothing is awaited before this, or the browser no longer counts it as the owner's tap.
        return await prompt.apply(credentials, args);
      } finally {
        release();
        if (read()?.id === note.id) forgetCutOff();
      }
    };
  const stop = () => {
    credentials.get = get;
    credentials.create = create;
  };
  try {
    credentials.get = noted(get);
    credentials.create = noted(create);
    return stop;
  } catch {
    // An extension can lock these. The page then works as it does without the watch.
    return () => undefined;
  }
}

/**
 * Whether a passkey prompt on `link` was cut off by its page closing. A prompt still up in another tab is not: that
 * tab holds its lock.
 */
export async function wasCutOff(link: string, now = Date.now()): Promise<boolean> {
  const note = read();
  if (note?.link !== link) return false;
  if (note.cut) return now - note.at <= REMEMBERED_MS;
  if (now - note.at > CUT_OFF_WITHIN_MS) return false;
  for (let waited = 0; await isHeld(note.id); waited += CLOSING_POLL_MS) {
    if (waited >= CLOSING_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, CLOSING_POLL_MS));
  }
  // The prompt may have settled during the wait.
  if (read()?.id !== note.id) return false;
  write({ ...note, cut: true });
  return true;
}

const lockOf = (id: string) => `${NOTE_KEY}:${id}`;

function hold(id: string): () => void {
  let release = () => undefined as void;
  const released = new Promise<void>((resolve) => (release = resolve));
  // A browser without locks, or that refuses one, leaves the note to decide alone.
  navigator.locks?.request(lockOf(id), () => released).catch(() => undefined); // eslint-disable-line ci-checks/no-swallowed-errors -- the note decides alone
  return release;
}

async function isHeld(id: string): Promise<boolean> {
  try {
    const { held } = await navigator.locks.query();
    return held?.some((lock) => lock.name === lockOf(id)) ?? false;
  } catch {
    return false;
  }
}

export function forgetCutOff() {
  try {
    localStorage.removeItem(NOTE_KEY);
  } catch {
    // Storage can be blocked; then nothing was noted either.
  }
}

function write(note: Note) {
  try {
    localStorage.setItem(NOTE_KEY, JSON.stringify(note));
  } catch {
    // Storage can be blocked; a cut off prompt then goes unnoticed, and the prompt itself still runs.
  }
}

function read(): Note | undefined {
  try {
    return JSON.parse(localStorage.getItem(NOTE_KEY) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}
