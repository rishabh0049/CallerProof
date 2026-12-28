# 5. Shared memory suggests what to check, never what the answer is

**Status:** accepted

## Context

A library's maintainers often cannot read their consumers' code. Recorded calls let them verify anyway,
if consumers can publish those calls somewhere both sides reach, and coding agents on both sides
benefit from the same record. Anything shared can also be wrong, stale or planted.

## Decision

Meko holds contracts, proven facts, explanations and decision traces. A contract is only a list of
calls to try: each one is replayed locally on both versions before anything is concluded. Stored
outcomes are used to reject calls that no longer reproduce, never to report a change. Recalled text is
shown as a note.

## Alternatives

- **A database of our own:** we would have to build sharing, access control and search, and agents
  could not use it through a standard protocol.
- **Contract files committed to the library repository:** works without a service and is supported
  (`--contract`), but needs a pull request from every consumer to stay current.

## Consequences

- A poisoned contract can waste replay time or go unused, but cannot fail a build.
- Without memory configured, everything except cross-repository sharing still works.
