import { plural } from 'callerproof/ledger';
import Link from 'next/link';
import { LibraryFilter } from '@/components/filter';
import { Scroll } from '@/components/scroll';
import { Verdict } from '@/components/verdict';
import { ago, first, formatDate, safe } from '@/lib/format';
import { ledger } from '@/lib/ledger';

export default async function Runs({
  searchParams,
}: {
  searchParams: Promise<{ library?: string | string[] }>;
}) {
  const selected = first((await searchParams).library);
  const all = await (await ledger()).listRuns(200);
  const libraries = [...new Set(all.map((run) => run.library.name))].sort();
  const runs = selected ? all.filter((run) => run.library.name === selected) : all;

  if (all.length === 0) {
    return (
      <>
        <h1>Runs</h1>
        <div className="card empty">
          <p>No runs recorded yet.</p>
          <p className="muted">
            Run <code>callerproof check</code> in your library. Point the dashboard at that project
            with <code>CALLERPROOF_LEDGER_DIR</code> or <code>DATABASE_URL</code>.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <h1>Runs</h1>
      <p className="lede">
        Which consumers a library change breaks, found before it is merged by replaying the calls
        they really make.
      </p>
      {libraries.length > 1 && (
        <LibraryFilter libraries={libraries} selected={selected} path="/" all="All libraries" />
      )}
      <Scroll label="Runs">
        <table>
          <caption className="visually-hidden">{plural(runs.length, 'run')}, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Result</th>
              <th scope="col">Library</th>
              <th scope="col">Compared</th>
              <th scope="col" className="number">
                Affected
              </th>
              <th scope="col" className="number">
                Changes
              </th>
              <th scope="col">Kind</th>
              <th scope="col">When</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td>
                  <Link href={`/runs/${run.id}`} className="row-link">
                    <Verdict value={run.verdict} />
                  </Link>
                </td>
                <td>{safe(run.library.name, 120)}</td>
                <td>
                  <code>
                    {safe(run.library.baseline, 60)} →{' '}
                    {run.library.workingCopy ? 'working copy' : safe(run.library.candidate, 60)}
                  </code>
                </td>
                <td className="number">
                  {run.affected === undefined ? '' : `${run.affected} of `}
                  {run.consumers}
                </td>
                <td className="number">{run.changes}</td>
                <td className="muted">{run.mode === 'check' ? 'Full check' : 'From contracts'}</td>
                <td className="muted">
                  <time dateTime={run.createdAt} title={formatDate(run.createdAt)}>
                    {ago(run.createdAt)}
                  </time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
    </>
  );
}
