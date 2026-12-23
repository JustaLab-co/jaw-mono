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
 * no page is left to hear the answer. Their user agent is plain Safari's. What gives them away is the link opening
 * again right after its own passkey prompt, sooner than a person could do it, so each prompt leaves a note here.
 *
 * The note stays when the prompt settles: the closed page can live on unseen for a while and hear its prompt fail.
 */
const NOTE_KEY = 'passkey-prompt';
/** ChatGPT opens the link again after about half a second. Switching apps to tap it again takes longer than this. */
export const REOPENED_WITHIN_MS = 3_000;
/** How long a cut off prompt is remembered: the app opens the link once more when the sheet closes. */
export const REMEMBERED_MS = 10 * 60_000;

/** `link` is the path and query, never the key in the fragment. */
type Note = { link: string; at: number; cut?: true };

/**
 * Notes each passkey prompt this page starts on `link`. Returns a function that stops it.
 *
 * `onEmpty` hears a prompt that came back with no passkey and no error, as in the Claude app on iPhone. A browser that
 * can use passkeys gives one or rejects, a cancel included. It is noted as cut off, so the link opened again offers
 * the browser at once, and `onEmpty` is not called when that note could not be kept.
 */
export function watchPasskeyPrompts(
  credentials: CredentialsContainer,
  link: string,
  onEmpty: () => void = () => undefined,
  now = Date.now
): () => void {
  const { get, create } = credentials;
  const noted =
    <A extends unknown[]>(prompt: (...args: A) => Promise<Credential | null>) =>
    (...args: A): Promise<Credential | null> => {
      write({ link, at: now() });
      const answer = prompt.apply(credentials, args);
      answer.then(
        (passkey) => {
          if (passkey === null && write({ link, at: now(), cut: true })) onEmpty();
        },
        () => undefined
      );
      return answer;
    };
  try {
    credentials.get = noted(get);
    credentials.create = noted(create);
  } catch {
    // An extension can lock these. The page then works as it does without the watch.
    return () => undefined;
  }
  return () => {
    credentials.get = get;
    credentials.create = create;
  };
}

/**
 * Whether the page that asked for a passkey on `link` was closed under its prompt. `openedAt` is when this page began
 * to load, so a slow network does not count against it.
 */
export function wasCutOff(link: string, openedAt = performance.timeOrigin): boolean {
  const note = read();
  if (note?.link !== link) return false;
  const since = openedAt - note.at;
  if (note.cut) return since <= REMEMBERED_MS;
  if (since < 0 || since > REOPENED_WITHIN_MS) return false;
  write({ ...note, cut: true });
  return true;
}

/** Loads `href` as a new page even when only its fragment differs, so the open dialog and the socket go with this one. */
export function openAgain(href: string) {
  window.history.replaceState(null, '', href);
  window.location.reload();
}

export function forgetCutOff() {
  try {
    localStorage.removeItem(NOTE_KEY);
  } catch {
    // Storage can be blocked; then nothing was noted either.
  }
}

function write(note: Note): boolean {
  try {
    localStorage.setItem(NOTE_KEY, JSON.stringify(note));
    return true;
  } catch {
    // Storage can be blocked; a cut off prompt then goes unnoticed, and the prompt itself still runs.
    return false;
  }
}

function read(): Note | undefined {
  try {
    return JSON.parse(localStorage.getItem(NOTE_KEY) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}
