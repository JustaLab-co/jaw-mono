import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { Suspense } from 'react';
import './globals.css';
import { AnalyticsProvider } from './providers/analytics-provider';

// The latin files Google Fonts serves for these families. Each is a variable
// font, so every weight of a family points to the same file. The weights stay
// separate faces, not a range, so an in-between weight such as font-[650]
// still snaps to the nearest one.
const inter = localFont({
  src: [
    { path: './fonts/inter-latin.woff2', weight: '400' },
    { path: './fonts/inter-latin.woff2', weight: '500' },
    { path: './fonts/inter-latin.woff2', weight: '600' },
    { path: './fonts/inter-latin.woff2', weight: '700' },
  ],
  variable: '--font-inter',
});

const jetbrainsMono = localFont({
  src: [
    { path: './fonts/jetbrains-mono-latin.woff2', weight: '400' },
    { path: './fonts/jetbrains-mono-latin.woff2', weight: '500' },
    { path: './fonts/jetbrains-mono-latin.woff2', weight: '600' },
  ],
  variable: '--font-jbmono',
});

const playfair = localFont({
  src: [
    { path: './fonts/playfair-display-latin.woff2', weight: '600' },
    { path: './fonts/playfair-display-latin.woff2', weight: '700' },
  ],
  variable: '--font-playfair',
  adjustFontFallback: 'Times New Roman',
});

export const metadata: Metadata = {
  title: 'JAW Demo',
  description: 'Walk through exactly what your users do: sign in, send, swap and delegate with a JAW smart account.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${inter.variable} ${jetbrainsMono.variable} ${playfair.variable} bg-paper text-ink font-sans leading-[1.45] antialiased [font-feature-settings:'ss01','cv01','tnum']`}
      >
        <Suspense fallback={null}>
          <AnalyticsProvider>{children}</AnalyticsProvider>
        </Suspense>
      </body>
    </html>
  );
}
