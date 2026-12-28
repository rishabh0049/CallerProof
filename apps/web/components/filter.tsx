import Link from 'next/link';

/** A row of links that filters a page by library, without client script. */
export function LibraryFilter({
  libraries,
  selected,
  path,
  all,
}: {
  libraries: string[];
  selected: string | undefined;
  path: string;
  /** Label for the unfiltered choice, when there is one. */
  all?: string;
}) {
  return (
    <nav className="filter" aria-label="Library">
      {all && (
        <Link href={path} aria-current={selected === undefined ? 'true' : undefined}>
          {all}
        </Link>
      )}
      {libraries.map((library) => (
        <Link
          key={library}
          href={{ pathname: path, query: { library } }}
          aria-current={selected === library ? 'true' : undefined}
        >
          {library}
        </Link>
      ))}
    </nav>
  );
}
