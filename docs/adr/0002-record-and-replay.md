# 2. Record at the library boundary and replay

**Status:** accepted

## Context

Running consumers' test suites against a change shows only what their assertions look at. A consumer
with a `try`/`catch` fallback, or a test that checks a prefix, passes while its behaviour changes.

## Decision

Record the calls crossing the library's public boundary during consumers' tests, then replay them
against both versions and compare the results themselves.

## Alternatives

- **Test results only:** simpler and works for anything with tests, but misses silent changes. Still
  done, as the first of the two signals.
- **Tracing inside the library (source transforms or the inspector):** more detail, but slows tests,
  changes stack traces and reports internal differences that no user can observe.

## Consequences

- Only inputs that can be rebuilt are usable. Sockets, streams and most class instances are skipped,
  and counted.
- Contracts are plain data, so they can be stored and shared, and verified without consumer code.
