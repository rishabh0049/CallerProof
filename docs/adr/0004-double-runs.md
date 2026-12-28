# 4. Run everything twice

**Status:** accepted

## Context

Real test suites are flaky and real libraries return timestamps, random ids and unordered output.
Comparing single runs would report noise as breakage.

## Decision

Tests run twice on the baseline, and again on the candidate when something newly fails. Calls are
replayed twice on the baseline and, when they differ, twice on the candidate. Anything unstable is
excluded and counted.

## Consequences

- Roughly doubles execution time. Replays are cheap, and consumers are checked in parallel.
- A genuine break that only happens sometimes is reported as flaky, not as a break.
