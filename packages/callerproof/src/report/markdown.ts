/**
 * Pull request comment. Everything that came from third-party code is escaped:
 * a test name must not be able to mention people, add links or forge sections.
 */

import { describeCall, describeChange } from '../domain/format.js';
import type { Run } from '../domain/types.js';
import { VERDICT_RANK } from '../domain/verdict.js';
import { mdBlock, mdCell, mdCode, mdText } from '../util/sanitize.js';
import {
  type ChangeGroup,
  candidateLabel,
  explanationSource,
  groupChanges,
  headline,
  plural,
  VERDICT_LABELS,
} from './view.js';

/** GitHub rejects comments over 65536 characters. */
const LIMIT = 60_000;
/** Bounds on the summary, so that it can never fill the comment by itself. */
const MAX_ROWS = 100;
const MAX_NOTES = 30;

export const COMMENT_MARKER = '<!-- callerproof-report -->';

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
    const testsOnly = consumer.verdict === 'compatible' && consumer.capture.status === 'disabled';
    if (testsOnly || consumer.verdict === 'inconclusive' || consumer.verdict === 'unexercised') {
      notes.push(`- ${mdText(consumer.name, 80)}: ${mdText(consumer.reasons.join('; '), 300)}`);
    }
    for (const test of consumer.tests?.newlyFailing.slice(0, 5) ?? []) {
      notes.push(`- ${mdText(consumer.name, 80)}: failing test ${mdCode(test)}`);
    }
  }
  if (notes.length) head.push(...notes.slice(0, MAX_NOTES), '');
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
  return out;
}
