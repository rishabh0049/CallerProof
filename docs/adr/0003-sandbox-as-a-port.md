# 3. All third-party code runs through one sandbox interface

**Status:** accepted

## Context

A check executes install steps, builds, tests, the change under review and recorded data. In CI that
change may come from a stranger.

## Decision

One interface, `Sandbox.run`, with Docker and bubblewrap implementations. No shell is ever involved:
commands are argument lists. Running on the host requires a command line flag; no configuration file
can turn isolation off.

The host treats every directory a sandbox has written to as hostile: it reads without following
links, writes by creating new files only, and refuses to mount anything that is not a real directory.

## Alternatives

- **In-process isolation (`vm`, worker threads):** not a security boundary in Node.js.
- **Docker only:** simpler, but excludes machines without a daemon.
- **Virtual machines:** stronger isolation, far slower, and not available on most CI runners.

## Consequences

- bubblewrap cannot limit memory or process counts; the tool says so when it uses it.
- Containers share the host kernel. Against a kernel exploit, run CallerProof on a disposable machine.
