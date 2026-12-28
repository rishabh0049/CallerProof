# 1. Verdicts come from execution only

**Status:** accepted

## Context

Whether a change breaks someone could be predicted by reading both sides' code, statically or with a
language model. Predictions are fast and cover paths no test reaches. They are also wrong often enough
that maintainers stop reading them.

## Decision

Only running code produces a verdict. A model may explain a finding and propose more inputs, which are
then executed; it cannot create, dismiss or grade a finding.

## Consequences

- Every finding can be reproduced by the reader.
- Paths no consumer test exercises are invisible, and the report says so rather than guessing.
- The tool is fully useful with no model configured.
