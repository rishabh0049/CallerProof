import type { Metadata, Viewport } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Nav } from '@/components/nav';
import './globals.css';

// Every page reads the ledger per request, and the CSP nonce needs that too.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: { default: 'CallerProof', template: '%s · CallerProof' },
  description: 'Which consumers a library change affects, and the proof.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { colorScheme: 'light dark' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <header className="topbar">
          <div>
            <Link href="/" className="brand">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M1.5 8.6 3.9 6.2l2.4 2.4 5.8-5.8 2.4 2.4-8.2 8.2z" />
              </svg>
              CallerProof
            </Link>
            <Nav />
          </div>
        </header>
        <main id="main">{children}</main>
      </body>
    </html>
  );
}
