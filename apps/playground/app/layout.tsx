import type { Metadata } from 'next';
import localFont from 'next/font/local';
import { Suspense } from 'react';
import './globals.css';
import { ThemeProvider } from './providers/theme-provider';
import { AnalyticsProvider } from './providers/analytics-provider';

// The latin variable files Google Fonts serves for these families, with each
// file's full weight range.
const interSans = localFont({
  src: [
    { path: './fonts/inter-latin.woff2', weight: '100 900', style: 'normal' },
    { path: './fonts/inter-latin-italic.woff2', weight: '100 900', style: 'italic' },
  ],
  variable: '--font-sans',
});

const jetbrainsMono = localFont({
  src: './fonts/jetbrains-mono-latin.woff2',
  weight: '100 800',
  variable: '--font-mono',
});

export const metadata: Metadata = {
  title: 'JAW.id Playground',
  description: 'JAW.id playground.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${interSans.variable} ${jetbrainsMono.variable} bg-background text-foreground antialiased`}>
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
          value={{ light: 'light', dark: 'dark' }}
        >
          <Suspense fallback={null}>
            <AnalyticsProvider>{children}</AnalyticsProvider>
          </Suspense>
        </ThemeProvider>
      </body>
    </html>
  );
}
