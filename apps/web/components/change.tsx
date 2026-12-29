import {
  type ChangeGroup,
  type Divergence,
  describeCall,
  describeChange,
  type Explanation,
  plural,
  type Run,
} from 'callerproof/ledger';
import { safe } from '@/lib/format';

const SHOWN = 5;

const INTENT: Record<Explanation['likelyIntent'], string> = {
  bugfix: 'Looks like a bug fix',
  accidental: 'Looks accidental',
  'intentional-change': 'Looks intentional',
  unknown: 'Intent unclear',
};

function Explain({ value, about }: { value: Explanation; about: string }) {
  return (
    <section className="explanation" aria-label={`Explanation of ${about}`}>
      <p className="explanation-source">
        {value.source === 'memory' ? 'Recalled from shared memory' : `Written by ${value.model}`} ·{' '}
        {INTENT[value.likelyIntent]} · check it against the evidence below
      </p>
      <p>{safe(value.summary)}</p>
      <dl>
        {value.reliedUpon && (
          <>
            <dt>Relied upon</dt>
            <dd>{safe(value.reliedUpon)}</dd>
          </>
        )}
        {value.consumerFix && (
          <>
            <dt>Consumer fix</dt>
            <dd>{safe(value.consumerFix)}</dd>
          </>
        )}
        {value.maintainerAction && (
          <>
            <dt>Maintainer action</dt>
            <dd>{safe(value.maintainerAction)}</dd>
          </>
        )}
      </dl>
      {value.probes && value.probes.length > 0 && (
        <details>
          <summary>{plural(value.probes.length, 'further input')} run on both versions</summary>
          <ul className="probes">
            {value.probes.map((probe) => (
              <li key={probe.call}>
                <code>{safe(probe.call, 300)}</code> {safe(probe.before, 200)} →{' '}
                {safe(probe.after, 200)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Evidence({ change, run }: { change: Divergence; run: Run }) {
  const effect = describeChange(change);
  const candidate = run.library.workingCopy ? 'your change' : run.library.candidate;
  return (
    <li>
      <p className="call">
        <code>{safe(describeCall(change.call, change.entry), 600)}</code>
      </p>
      <p className="origin">
        {safe(change.consumer, 120)}
        {change.at && <span> · {safe(change.at, 200)}</span>}
      </p>
      <dl className="compare">
        <div>
          <dt>Before · {safe(run.library.baseline, 80)}</dt>
          <dd>
            <code>{safe(effect.before, 800)}</code>
          </dd>
        </div>
        <div className={`after after-${change.severity}`}>
          <dt>After · {safe(candidate, 80)}</dt>
          <dd>
            <code>{safe(effect.after, 800)}</code>
          </dd>
        </div>
      </dl>
      {change.accepted && <p className="origin">Accepted: {safe(change.accepted.reason, 300)}</p>}
      {change.repro && (
        <details>
          <summary>
            Reproduction script
            <span className="muted">
              {change.repro.proven ? ' · verified on both versions' : ' · not run'}
            </span>
          </summary>
          <pre>{safe(change.repro.script, 20_000)}</pre>
        </details>
      )}
      {!change.accepted && (
        <p className="accept">
          Intended? <code>callerproof accept {change.id} --reason "…"</code>
        </p>
      )}
    </li>
  );
}

export function ChangeCard({ group, run }: { group: ChangeGroup; run: Run }) {
  const rest = group.calls.slice(SHOWN);
  return (
    <article className="card change">
      <header>
        <h3>
          <code>{safe(group.export, 120)}</code>
        </h3>
        <span className={`tag tag-${group.severity}`}>{group.label}</span>
        <p className="muted">
          {group.consumers.map((name) => safe(name, 80)).join(', ')} ·{' '}
          {plural(group.calls.length, 'recorded call')}
        </p>
      </header>
      {group.explanation && (
        <Explain value={group.explanation} about={`${safe(group.export, 120)} ${group.label}`} />
      )}
      <ol className="evidence">
        {group.calls.slice(0, SHOWN).map((change) => (
          <Evidence key={`${change.consumer}:${change.id}`} change={change} run={run} />
        ))}
      </ol>
      {rest.length > 0 && (
        <details className="more">
          <summary>Show {plural(rest.length, 'more call')}</summary>
          <ol className="evidence">
            {rest.map((change) => (
              <Evidence key={`${change.consumer}:${change.id}`} change={change} run={run} />
            ))}
          </ol>
        </details>
      )}
    </article>
  );
}
