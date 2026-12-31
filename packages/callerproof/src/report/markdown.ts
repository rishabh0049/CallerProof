/**
 * Pull request comment. Everything that came from third-party code is escaped:
 * a test name must not be able to mention people, add links or forge sections.
 */

import { describeCall, describeChange } from '../domain/format.js';
import {
  acceptedChanges,
  type ChangeGroup,
  candidateLabel,
  explanationSource,
  groupChanges,
  headline,
  memorySummary,
  plural,
  VERDICT_LABELS,
} from '../domain/summary.js';
import type { ConsumerResult, Run } from '../domain/types.js';
import { VERDICT_RANK } from '../domain/verdict.js';
import { mdBlock, mdCell, mdCode, mdText } from '../util/sanitize.js';

/** GitHub rejects comments over 65536 characters. */
const LIMIT = 60_000;
/** Bounds on the summary, so that it can never fill the comment by itself. */
const MAX_ROWS = 100;
const MAX_NOTES = 30;
const MAX_ACCEPTED = 15;
/** Enough of a failing suite to see the assertion, without burying the finding. */
const MAX_OUTPUTS = 3;
const OUTPUT_LINES = 40;
const OUTPUT_CHARS = 3000;

const COMMENT_MARKER = '<!-- callerproof-report -->';

function section(group: ChangeGroup, withRepro: boolean): string {
  const [example] = group.calls;
  if (!example) return '';
  const change = describeChange(example);
  const lines = [
    `### ${mdCode(group.export)} ${group.label}`,
    '',
    `Affects ${group.consumers.map((c) => mdText(c, 80)).join(', ')} (${plural(group.calls.length, 'recorded call')}).`,
    '',
    '| | |',
    '|---|---|',
    `| Call | ${mdCell(describeCall(example.call, group.entry), 300)} |`,
    `| Before | ${mdCell(change.before, 300)} |`,
    `| After | ${mdCell(change.after, 300)} |`,
  ];
  if (example.at) lines.push(`| Called from | ${mdCell(example.at, 200)} |`);
  lines.push('');
  const { explanation } = group;
  if (explanation) {
    lines.push(`${mdText(explanation.summary, 600)} _(${explanationSource(explanation)})_`, '');
    if (explanation.consumerFix) {
      lines.push(`**Consumer fix:** ${mdText(explanation.consumerFix, 600)}`, '');
    }
  }
  const proven = group.calls.find((call) => call.repro?.proven);
  if (withRepro && proven?.repro) {
    lines.push(
      '<details><summary>Reproduction: passes on the old version, fails on this one</summary>',
      '',
      mdBlock(proven.repro.script, 'js'),
      '',
      '</details>',
      '',
    );
  }
  lines.push(
    `Intended? ${mdCode(`callerproof accept ${(proven ?? example).id} --reason "why"`)}`,
    '',
  );
  return lines.join('\n');
}

/** Why the tests failed, or could not run, in the consumer's own words. */
function testOutput(consumer: ConsumerResult): string {
  const output = consumer.tests?.output?.trim();
  if (!output) return '';
  const tail = output.split('\n').slice(-OUTPUT_LINES).join('\n').slice(-OUTPUT_CHARS);
  return [`<details><summary>Test output</summary>`, '', mdBlock(tail), '', '</details>', ''].join(
    '\n',
  );
}

const MAX_COMMENT = 65_000;

export function renderMarkdown(run: Run): string {
  const { library } = run;
  // Worst first, so that whatever is left out matters least.
  const consumers = [...run.consumers].sort(
    (a, b) => VERDICT_RANK.indexOf(a.verdict) - VERDICT_RANK.indexOf(b.verdict),
  );
  const listed = consumers.slice(0, MAX_ROWS);
  const head = [
    COMMENT_MARKER,
    `## CallerProof: ${headline(run)}`,
    '',
    `${mdCode(library.name)} ${mdCode(library.baseline)} → ${run.library.workingCopy ? 'this change' : mdCode(candidateLabel(run))}`,
    '',
    '| Consumer | Result | Tests | Calls replayed |',
    '|---|---|---|---|',
    ...listed.map((consumer) => {
      const { tests, capture } = consumer;
      const testText = !tests?.ran
        ? '—'
        : tests.newlyFailing.length
          ? `${tests.newlyFailing.length} newly failing`
          : 'pass as before';
      const calls = capture.status === 'ok' ? String(capture.replayed) : '—';
      return `| ${mdText(consumer.name, 80)} | ${VERDICT_LABELS[consumer.verdict]} | ${testText} | ${calls} |`;
    }),
    '',
  ];
  if (consumers.length > listed.length) {
    head.push(`${consumers.length - listed.length} more consumers are in the full report.`, '');
  }
  const notes: string[] = [];
  for (const consumer of listed) {
    const testsOnly =
      consumer.verdict === 'compatible' &&
      (consumer.capture.status === 'disabled' || consumer.capture.replayed === 0);
    if (testsOnly || consumer.verdict === 'inconclusive' || consumer.verdict === 'unexercised') {
      notes.push(`- ${mdText(consumer.name, 80)}: ${mdText(consumer.reasons.join('; '), 300)}`);
    }
    for (const test of consumer.tests?.newlyFailing.slice(0, 5) ?? []) {
      notes.push(`- ${mdText(consumer.name, 80)}: failing test ${mdCode(test)}`);
    }
  }
  if (notes.length) head.push(...notes.slice(0, MAX_NOTES), '');
  const accepted = acceptedChanges(run);
  if (accepted.length) {
    head.push('**Accepted as intended**', '');
    for (const group of accepted.slice(0, MAX_ACCEPTED)) {
      const who = group.consumers.map((c) => mdText(c, 80)).join(', ');
      head.push(`- ${mdCode(group.export)} ${group.label} (${who}): ${mdText(group.reason, 300)}`);
    }
    head.push('');
  }
  const removed = run.surface.filter((change) => change.change === 'removed');
  for (const change of removed.slice(0, 15)) {
    head.push(
      `- Export ${mdCode(change.export)} was removed; ${change.usedBy.length ? `used by ${change.usedBy.map((c) => mdText(c, 80)).join(', ')}` : 'no known user'}.`,
    );
  }
  if (removed.length) head.push('');

  let out = head.join('\n');
  const groups = groupChanges(run);
  let shown = 0;
  for (const group of groups) {
    let next = section(group, true);
    // A very large script must not hide the change itself.
    if (out.length + next.length > LIMIT) next = section(group, false);
    if (out.length + next.length > LIMIT) break;
    out += `\n${next}`;
    shown++;
  }
  if (shown < groups.length)
    out += `\n${groups.length - shown} more changes are in the full report.\n`;
  const remembered = memorySummary(run);
  if (remembered) out += `\n_${mdText(remembered, 300)}_\n`;
  let outputs = 0;
  for (const consumer of listed) {
    const block = testOutput(consumer);
    if (!block) continue;
    const next = `\n### Test output of ${mdText(consumer.name, 80)}\n\n${block}`;
    if (outputs === MAX_OUTPUTS || out.length + next.length > LIMIT) break;
    out += next;
    outputs++;
  }
  // GitHub refuses a longer comment, which would leave the previous one standing.
  return out.length > MAX_COMMENT
    ? `${out.slice(0, MAX_COMMENT)}\n\n_Cut off: see the run report._\n`
    : out;
}
