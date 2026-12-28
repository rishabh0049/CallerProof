# 6. Files by default, PostgreSQL for teams

**Status:** accepted

## Context

A first run should need no setup. A team wants history in one place and a dashboard over it.

## Decision

A `Ledger` interface with a JSON file implementation (default) and a PostgreSQL one. The PostgreSQL
ledger also keeps a table of which consumer calls which export, so that question can be answered in
SQL.

## Consequences

- Files are easy to inspect and upload as CI artifacts, but listing reads every run.
- The PostgreSQL schema is created on first use under an advisory lock, so parallel runs do not race.
