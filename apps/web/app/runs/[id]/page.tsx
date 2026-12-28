import {
  candidateLabel,
  groupChanges,
  headline,
  plural,
  RUN_ID,
  type Run,
  seconds,
} from 'callerproof/ledger';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChangeCard } from '@/components/change';
import { Verdict } from '@/components/verdict';
import { formatDate, safe } from '@/lib/format';
import { ledger } from '@/lib/ledger';

export const metadata: Metadata = { title: 'Run' };

function Summary({ run, changes }: { run: Run; changes: number }) {
  const count = (...verdicts: string[]) =>
    run.consumers.filter((consumer) => verdicts.includes(consumer.verdict)).length;
  const replayed = run.consumers.reduce((sum, consumer) => sum + consumer.capture.replayed, 0);
  const tiles = [
    ['Consumers affected', `${count('broken', 'changed')} of ${run.consumers.length}`],
    ['Behaviour changes', String(changes)],
    ['Calls replayed', String(replayed)],
    ['Not verified', String(count('inconclusive', 'unexercised'))],
  ];
  return (
    <dl className="tiles">
      {tiles.map(([label, value]) => (
        <div key={label} className="card">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!RUN_ID.test(id)) notFound();
  const run = await (await ledger()).getRun(id);
  if (!run) notFound();

  const groups = groupChanges(run);
  const accepted = run.consumers.flatMap((c) => c.divergences.filter((d) => d.accepted)).length;
  const surface = run.surface.filter((change) => change.change !== 'added');
  const added = run.surface.length - surface.length;

  return (
    <>
      <p className="breadcrumb">
        <Link href="/">Runs</Link> / <code>{run.id.slice(0, 8)}</code>
      </p>
      <header className="run-header">
        <Verdict value={run.verdict} />
        <h1>{headline(run)}</h1>
        <p className="muted">
          <strong>{safe(run.library.name, 120)}</strong>{' '}
          <code>
            {safe(run.library.baseline, 60)} → {safe(candidateLabel(run), 60)}
          </code>{' '}
          · {run.mode === 'check' ? 'full check' : 'verified from contracts'} ·{' '}
          <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time> ·{' '}
          {seconds(run.durationMs)}
        </p>
      </header>

      {run.warnings.length > 0 && (
        <ul className="card warnings" aria-label="Warnings">
          {run.warnings.map((warning) => (
            <li key={warning}>{safe(warning, 500)}</li>
          ))}
        </ul>
      )}

      <Summary run={run} changes={groups.length} />

      <section aria-labelledby="changes">
        <h2 id="changes">Behaviour changes</h2>
        {groups.length === 0 && (
          <p className="card empty muted">
            No unaccepted behaviour change was proven.
            {accepted > 0 && ` ${plural(accepted, 'change')} previously accepted.`}
          </p>
        )}
        {groups.map((group) => (
          <ChangeCard
            key={`${group.entry}#${group.export}#${group.label}#${group.calls[0]?.id}`}
            group={group}
            run={run}
          />
        ))}
      </section>

      <section aria-labelledby="consumers">
        <h2 id="consumers">Consumers</h2>
        <div className="card scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Result</th>
                <th scope="col">Consumer</th>
                <th scope="col">Why</th>
                <th scope="col" className="number">
                  Replayed
                </th>
                <th
                  scope="col"
                  className="number"
                  title="Calls left out because they did not give the same result twice"
                >
                  Not reproducible
                </th>
              </tr>
            </thead>
            <tbody>
              {run.consumers.map((consumer) => (
                <tr key={consumer.name}>
                  <td>
                    <Verdict value={consumer.verdict} />
                  </td>
                  <td>{safe(consumer.name, 120)}</td>
                  <td className="wrap">
                    {consumer.reasons.map((reason) => safe(reason, 600)).join(' · ') || (
                      <span className="muted">No change observed</span>
                    )}
                    {consumer.tests && consumer.tests.newlyFailing.length > 0 && (
                      <ul className="failing">
                        {consumer.tests.newlyFailing.slice(0, 10).map((test) => (
                          <li key={test}>
                            <code>{safe(test, 300)}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                    {consumer.tests?.output && (
                      <details>
                        <summary>Test output</summary>
                        <pre>{safe(consumer.tests.output, 20_000)}</pre>
                      </details>
                    )}
                  </td>
                  <td className="number">
                    {consumer.capture.replayed} / {consumer.capture.recorded}
                  </td>
                  <td className="number">{consumer.capture.unreproducible}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {(surface.length > 0 || added > 0) && (
        <section aria-labelledby="surface">
          <h2 id="surface">Public API</h2>
          {added > 0 && <p className="muted">{plural(added, 'export')} added.</p>}
          {surface.length > 0 && (
            <div className="card scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Export</th>
                    <th scope="col">Change</th>
                    <th scope="col">Used by</th>
                  </tr>
                </thead>
                <tbody>
                  {surface.map((change) => (
                    <tr key={`${change.entry}#${change.export}`}>
                      <td>
                        <code>{safe(change.export, 120)}</code>
                      </td>
                      <td>{change.change === 'removed' ? 'Removed' : 'Type changed'}</td>
                      <td className={change.usedBy.length ? undefined : 'muted'}>
                        {change.usedBy.map((name) => safe(name, 80)).join(', ') || 'No known user'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </>
  );
}
