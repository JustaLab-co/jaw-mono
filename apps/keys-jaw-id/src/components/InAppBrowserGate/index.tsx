'use client';

import { useEffect, useState, type ReactNode } from 'react';
import {
  browserLink,
  forgetCutOff,
  isInAppBrowser,
  phoneOf,
  watchPasskeyPrompts,
  wasCutOff,
  type Phone,
} from '../../lib/in-app-browser';

type Offer = { link: string; phone: Phone | undefined; cutOff: boolean };

/**
 * Stands before an owner link's page. In an in-app browser where passkeys do not work it offers the same link in
 * Safari, or the default browser on Android. Until the owner chooses to continue, the page behind it does not mount, so it takes neither the
 * key from the address nor the request from the server.
 */
export function InAppBrowserGate({ children }: { children: ReactNode }) {
  // Undefined until the browser is known, which the server cannot tell; null lets the page through.
  const [offer, setOffer] = useState<Offer | null>();

  useEffect(() => {
    const { userAgent, maxTouchPoints, credentials } = navigator;
    const { pathname, search, hash, href } = window.location;
    const phone = phoneOf(userAgent, maxTouchPoints);
    const link = pathname + search;
    // A reload has no key in its address, only a link that was opened does. So a reload is never taken for an app
    // opening the link again, and there is always a whole link to offer.
    const whole = hash.length > 1;
    // Only seen on iPhone. On Android a Custom Tab shares Chrome's storage, so the note would follow the link there.
    const cutOff = whole && phone === 'ios' && wasCutOff(link);
    // Safari and Chrome on a phone always have this, so without it the sign in screen could only fail.
    const noPasskeys = phone !== undefined && !window.PublicKeyCredential;
    setOffer(cutOff || (whole && (noPasskeys || isInAppBrowser(userAgent))) ? { link: href, phone, cutOff } : null);
    return phone === 'ios' && credentials ? watchPasskeyPrompts(credentials, link) : undefined;
  }, []);

  if (offer === undefined) return <Screen>Loading...</Screen>;
  if (offer === null) return children;
  return (
    <OpenInBrowser
      {...offer}
      onContinue={() => {
        forgetCutOff();
        setOffer(null);
      }}
    />
  );
}

function OpenInBrowser({ link, phone, cutOff, onContinue }: Offer & { onContinue: () => void }) {
  const [copy, setCopy] = useState<'copied' | 'blocked'>();
  const href = browserLink(link, phone);
  const name = phone === 'android' ? 'your browser' : 'Safari';

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopy('copied');
    } catch {
      setCopy('blocked');
    }
  };

  return (
    <Screen>
      <span className="text-foreground block text-xl font-semibold">Open this in your browser</span>
      <span className="mt-2 block">
        {cutOff
          ? // The page that closed had connected. The server keeps a connect link, and a send it may have got, with it.
            'This app closed the page during your passkey. Continue in Safari. If the link no longer works there, ask for a new one.'
          : "Passkeys do not work in this app's browser. Your request carries over."}
      </span>
      {href && (
        <a
          href={href}
          className="bg-primary text-primary-foreground mt-6 block rounded-lg px-4 py-3 text-sm font-semibold"
        >
          Open in {name}
        </a>
      )}
      {cutOff && (
        // This view is Apple's own, whose toolbar opens the address in Safari, key included.
        <span className="mt-2 block">If nothing happens, tap the compass button in the toolbar.</span>
      )}
      {phone === 'android' && (
        // The app decides whether an `intent:` link opens, and does not say when it does not.
        <span className="mt-2 block">If nothing happens, copy the link and paste it in your browser.</span>
      )}
      <button
        type="button"
        onClick={copyLink}
        className="bg-secondary text-secondary-foreground mt-3 block w-full cursor-pointer rounded-lg px-4 py-3 text-sm font-semibold"
      >
        Copy link
      </button>
      <span role="status" className="mt-2 block">
        {copy === 'copied' && `Link copied. Paste it in ${name}.`}
        {copy === 'blocked' && `This app blocked copying. Copy the link below and paste it in ${name}.`}
      </span>
      {copy === 'blocked' && (
        <input
          readOnly
          aria-label="Link"
          value={link}
          onFocus={(event) => event.target.select()}
          className="bg-muted text-foreground mt-2 w-full rounded p-2 font-mono text-xs"
        />
      )}
      <button type="button" onClick={onContinue} className="mt-6 cursor-pointer text-sm underline">
        Continue here anyway
      </button>
    </Screen>
  );
}

function Screen({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center font-sans">
      <div className="max-w-md p-12 text-center">
        <div className="text-muted-foreground text-sm leading-relaxed">{children}</div>
      </div>
    </div>
  );
}
