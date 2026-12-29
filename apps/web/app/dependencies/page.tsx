import { describeCall, describeOutcome, plural } from 'callerproof/ledger';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LibraryFilter } from '@/components/filter';
import { Scroll } from '@/components/scroll';
import { first, formatDate, safe } from '@/lib/format';
import { ledger } from '@/lib/ledger';
import { dependencyMatrix, HEAT_STEPS, type Row } from '@/lib/matrix';

export const metadata: Metadata = { title: 'Dependencies' };

function Calls({ row, library }: { row: Row; library: string }) {
  return (
    <section aria-labelledby="calls">
      <h2 id="calls">
        Calls to <code>{safe(row.export, 120)}</code>
      </h2>
      <Scroll label="Calls to this export">
        <table>
          <thead>
            <tr>
              <th scope="col">Consumer</th>
              <th scope="col">Call</th>
              <th scope="col">Result its tests saw</th>
              <th scope="col">Where</th>
            </tr>
          </thead>
          <tbody>
            {row.cells.flatMap((cell) =>
              cell.calls.slice(0, 50).map((call) => (
                <tr key={`${cell.consumer}:${call.id}`}>
                  <td>{safe(cell.consumer, 80)}</td>
                  <td className="wrap">
                    <code>{safe(describeCall(call, library), 400)}</code>
                  </td>
                  <td className="wrap">
                    <code>{safe(describeOutcome(call.outcome), 300)}</code>
                  </td>
                  <td className="muted">{call.at ? safe(call.at, 160) : '—'}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      </Scroll>
    </section>
  );
}

export default async function Dependencies({
  searchParams,
}: {
  searchParams: Promise<{ library?: string | string[]; export?: string | string[] }>;
}) {
  const query = await searchParams;
  const contracts = await (await ledger()).listContracts();
  const libraries = [...new Set(contracts.map((contract) => contract.library))].sort();
  const wanted = first(query.library);
  const library = wanted && libraries.includes(wanted) ? wanted : libraries[0];

  if (!library) {
    return (
      <>
        <h1>Dependencies</h1>
        <div className="card empty">
          <p>No contracts published yet.</p>
          <p className="muted">
            A contract is written when <code>callerproof check</code> records a consumer, or when a
            consumer runs <code>callerproof record</code> itself.
          </p>
        </div>
      </>
    );
  }

  const own = contracts.filter((contract) => contract.library === library);
  const matrix = dependencyMatrix(own);
  const selected = matrix.rows.find((row) => row.key === first(query.export));

  return (
    <>
      <h1>Dependencies</h1>
      {libraries.length > 1 && (
        <LibraryFilter libraries={libraries} selected={library} path="/dependencies" />
      )}
      <p className="muted">
        Distinct calls each consumer's tests made into <strong>{safe(library, 120)}</strong>. Select
        an export to see them.
      </p>

      <Scroll label="Calls by export and consumer">
        <table className="matrix">
          <thead>
            <tr>
              <th scope="col">Export</th>
              {matrix.consumers.map((consumer) => (
                <th scope="col" key={consumer} className="column">
                  {safe(consumer, 40)}
                </th>
              ))}
              <th scope="col" className="number">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {matrix.rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  <Link
                    href={{ pathname: '/dependencies', query: { library, export: row.key } }}
                    aria-current={selected?.key === row.key ? 'true' : undefined}
                  >
                    <code>{safe(row.export, 80)}</code>
                  </Link>
                  {row.entry !== library && <span className="muted"> {safe(row.entry, 80)}</span>}
                </th>
                {row.cells.map((cell) => (
                  <td
                    key={cell.consumer}
                    className={`number heat heat-${cell.step}`}
                    title={`${safe(cell.consumer, 80)}: ${plural(cell.calls.length, 'call')} to ${safe(row.export, 80)}`}
                  >
                    {cell.calls.length || (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="visually-hidden">unused</span>
                      </>
                    )}
                  </td>
                ))}
                <td className="number">{row.total}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      <p className="legend muted">
        Fewer
        {Array.from({ length: HEAT_STEPS }, (_, index) => index + 1).map((step) => (
          <span key={step} className={`swatch heat-${step}`} />
        ))}
        More · busiest cell: {plural(matrix.max, 'call')}
      </p>

      {selected && <Calls row={selected} library={library} />}

      <section aria-labelledby="contracts">
        <h2 id="contracts">Contracts</h2>
        <Scroll label="Contract table">
          <table>
            <thead>
              <tr>
                <th scope="col">Consumer</th>
                <th scope="col">Recorded on</th>
                <th scope="col">Revision</th>
                <th scope="col" className="number">
                  Calls
                </th>
                <th scope="col">When</th>
              </tr>
            </thead>
            <tbody>
              {own.map((contract) => (
                <tr key={contract.consumer}>
                  <td>{safe(contract.consumer, 120)}</td>
                  <td>
                    <code>{safe(contract.libraryVersion, 40)}</code>
                  </td>
                  <td className="muted">{safe(contract.revision?.slice(0, 12) ?? '—', 40)}</td>
                  <td className="number">{contract.calls.length}</td>
                  <td className="muted">{formatDate(contract.recordedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      </section>
    </>
  );
}
