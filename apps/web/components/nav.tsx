'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const LINKS = [
  { href: '/', label: 'Runs', active: (path: string) => path === '/' || path.startsWith('/runs') },
  {
    href: '/dependencies',
    label: 'Dependencies',
    active: (path: string) => path.startsWith('/dependencies'),
  },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav aria-label="Main">
      {LINKS.map((link) => (
        <Link
          key={link.href}
          href={link.href}
          aria-current={link.active(path) ? 'page' : undefined}
        >
          {link.label}
        </Link>
      ))}
    </nav>
  );
}
