import Link from 'next/link';

export default function NotFound() {
  return (
    <>
      <h1>Not found</h1>
      <p className="muted">
        Nothing is recorded at this address. <Link href="/">See all runs</Link>.
      </p>
    </>
  );
}
