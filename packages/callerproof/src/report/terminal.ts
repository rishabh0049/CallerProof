import { styleText } from 'node:util';
import { describeCall, describeChange } from '../domain/format.js';
import {
  acceptedChanges,
  candidateLabel,
  explanationSource,
  groupChanges,
  headline,
  memorySummary,
  plural,
  seconds,
  VERDICT_LABELS,
} from '../domain/summary.js';
import type { ConsumerVerdict, Run } from '../domain/types.js';
import { clean, oneLine } from '../util/sanitize.js';

type Style = Parameters<typeof styleText>[0];

/** Of a suite that could not run: usually enough to say why. */
const OUTPUT_LINES = 8;
const VERDICT_STYLE: Record<ConsumerVerdict, Style> = {
  broken: 'red',
  changed: 'yellow',
  inconclusive: 'magenta',
  unexercised: 'gray',
  compatible: 'green',
};

export function renderTerminal(run: Run, options: { color: boolean }): string {
  const paint = (style: Style, text: string) =>
    options.color ? styleText(style, text, { validateStream: false }) : text;
  const out: string[] = [];
  const { library } = run;
  out.push(
    '',
    `${paint('bold', headline(run))}  ${paint('gray', `${library.name} ${library.baseline} → ${candidateLabel(run)}, ${seconds(run.durationMs)}`)}`,
    '',
  );

  const width = Math.min(40, Math.max(...run.consumers.map((c) => c.name.length), 8));
  for (const consumer of run.consumers) {
    const facts: string[] = [];
    if (consumer.tests?.ran) {
      const failing = consumer.tests.newlyFailing.length;
      const { total } = consumer.tests;
      facts.push(
        failing
          ? `${failing} newly failing`
          : total
            ? `${plural(total, 'test')} unchanged`
            : 'tests unchanged',
      );
      const already = consumer.tests.alreadyFailing.length;
      if (already) facts.push(`${already} already failing`);
    }
    if (consumer.capture.status === 'ok')
      facts.push(`${plural(consumer.capture.replayed, 'call')} replayed`);
    if (consumer.capture.unreproducible) {
      facts.push(`${consumer.capture.unreproducible} did not reproduce`);
    }
    if (consumer.capture.skipped.capped) facts.push('recording limit reached');
    const label = VERDICT_LABELS[consumer.verdict].padEnd(13);
    out.push(
      `  ${paint(VERDICT_STYLE[consumer.verdict], label)}  ${oneLine(consumer.name, width).padEnd(width)}  ${paint('gray', facts.join(', '))}`,
    );
    // A pass that rests on the tests alone says so.
    const testsOnly =
      consumer.verdict === 'compatible' &&
      (consumer.capture.status === 'disabled' || consumer.capture.replayed === 0);
    if (testsOnly || consumer.verdict === 'inconclusive' || consumer.verdict === 'unexercised') {
      for (const reason of consumer.reasons) {
        // Install warnings would crowd out the error itself.
        const lines = clean(reason)
          .split('\n')
          .filter((line) => !/^\s*npm warn/i.test(line));
        for (const line of lines.slice(0, 8)) {
          out.push(paint('gray', `                   ${line}`));
        }
      }
    }
    for (const test of consumer.tests?.newlyFailing.slice(0, 5) ?? []) {
      out.push(`                   ${paint('red', '✗')} ${oneLine(test, 120)}`);
    }
    // Tests that could not run at all: the last lines usually say why.
    if (consumer.tests && !consumer.tests.ran && consumer.tests.output) {
      const lines = clean(consumer.tests.output)
        .split('\n')
        .filter((line) => line.trim());
      // The first failure says why; the last lines are often only totals.
      const first = lines.findIndex((line) => /^\s*not ok\b|\b\w*Error\b/.test(line));
      const shown =
        first < 0 ? lines.slice(-OUTPUT_LINES) : lines.slice(first, first + OUTPUT_LINES);
      for (const line of shown) {
        out.push(paint('gray', `                   | ${oneLine(line, 140)}`));
      }
    }
  }

  const groups = groupChanges(run);
  if (groups.length) out.push('', paint('bold', 'Behaviour changes'), '');
  for (const group of groups.slice(0, 20)) {
    const [example] = group.calls;
    if (!example) continue;
    const change = describeChange(example);
    out.push(
      `  ${paint(group.severity === 'breaking' ? 'red' : 'yellow', `${oneLine(group.export, 80)} ${group.label}`)}  ${paint('gray', `${plural(group.calls.length, 'call')}, ${group.consumers.map((c) => oneLine(c, 40)).join(', ')}`)}`,
      `    call    ${oneLine(describeCall(example.call, group.entry), 160)}`,
      `    before  ${oneLine(change.before, 160)}`,
      `    after   ${oneLine(change.after, 160)}`,
    );
    if (example.at) out.push(`    at      ${oneLine(example.at, 160)}`);
    if (group.explanation) {
      const source = paint('gray', `(${explanationSource(group.explanation)})`);
      out.push(`    why     ${oneLine(group.explanation.summary, 300)} ${source}`);
    }
    const proven = group.calls.find((call) => call.repro?.proven);
    const id = proven ?? example;
    out.push(
      paint(
        'gray',
        `    id      ${id.id}${proven ? '  (reproduction verified on both versions)' : ''}`,
      ),
      '',
    );
  }
  if (groups.length > 20) out.push(`  … and ${groups.length - 20} more, see the JSON report`, '');

  const accepted = acceptedChanges(run);
  if (accepted.length) {
    out.push(paint('bold', 'Accepted as intended'), '');
    for (const group of accepted.slice(0, 15)) {
      const who = group.consumers.map((c) => oneLine(c, 40)).join(', ');
      out.push(
        `  ${oneLine(group.export, 80)} ${group.label}  ${paint('gray', who)}`,
        paint('gray', `    reason  ${oneLine(group.reason, 160)}`),
      );
    }
    out.push('');
  }
  const removed = run.surface.filter((change) => change.change !== 'added');
  if (removed.length) {
    out.push(paint('bold', 'Exports'), '');
    for (const change of removed.slice(0, 15)) {
      const users = change.usedBy.length ? `used by ${change.usedBy.join(', ')}` : 'no known user';
      out.push(
        `  ${oneLine(change.export, 60)} ${change.change === 'removed' ? 'was removed' : 'changed type'}  ${paint('gray', oneLine(users, 100))}`,
      );
    }
    out.push('');
  }
  const remembered = memorySummary(run);
  if (remembered) out.push(paint('gray', oneLine(remembered, 300)), '');
  for (const warning of run.warnings) out.push(paint('yellow', `warning: ${oneLine(warning)}`));
  if (groups.length) {
    out.push(paint('gray', 'Intended? Record it with: callerproof accept <id> --reason "..."'), '');
  }
  return out.join('\n');
}
