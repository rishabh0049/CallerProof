# Architecture

## The problem

A library's maintainer needs to answer one question before merging: _which of my users will this
change break, and how?_ Three constraints shape the design.

1. **The evidence must be real.** A false alarm costs trust quickly, so nothing is reported that was
   not reproduced by running both versions.
2. **The code is hostile until proven otherwise.** Consumers, their dependencies and the change under
   review all execute.
3. **"Could not check" is not "safe".** Every gap is visible in the verdict.

## High-level design

```mermaid
flowchart TB
    GHA[GitHub Action] --> CLI[Command line]
    CLI --> APP
    MCP[MCP server] --> APP
    APP[Application: check, verify, record] --> PIPE
    subgraph PIPE[Pipeline]
        direction LR
        LIB[pack library] --> CON[install consumer] --> TEST[run tests] --> CAP[record] --> DIFF[replay] --> PROVE[prove]
    end
    PIPE --> SB[(Sandbox: Docker or bubblewrap)]
    APP --> LED[(Ledger: files or PostgreSQL)]
    APP --> MEM[(Memory: Meko)]
    APP --> LLM[(Model: optional)]
    DASH[Dashboard, read only] --> LED
```

Verdicts are produced by the pipeline, which depends only on the sandbox. The ledger, memory and model
sit at the application layer, so none of them can change a result. Their failures become warnings, so a
finished check is never lost. The exceptions are `verify` and `record`, which fail if configured shared
memory cannot be reached: checking against part of the contracts would look like a pass, and a record
nobody receives would look shared.

## A check, step by step

```mermaid
sequenceDiagram
    participant H as CallerProof (host)
    participant S as Sandbox
    H->>S: pack the working copy, fetch the baseline release
    H->>S: install each version into its own harness
    loop each consumer
        H->>S: install the consumer
        H->>H: two trees that differ only in the library's files
        H->>S: run tests on the baseline, twice
        H->>S: run tests on the candidate (again if something newly fails)
        H->>S: run tests with the baseline instrumented
        S-->>H: recorded calls
        H->>S: replay on the baseline, twice
        H->>S: replay on the candidate, again if anything differs
        H->>S: run each reproduction script on both versions
    end
    H->>H: verdicts, report, ledger, memory
```

## Source layout

| Path (`packages/callerproof/`) | Responsibility                                                          |
| ------------------------------ | ----------------------------------------------------------------------- |
| `runtime/`                     | Code that runs inside the sandbox: recorder, replayer, value codec      |
| `src/cli/`, `src/mcp/`         | The command line and the MCP server                                     |
| `src/app.ts`                   | What both of them call: joins the pipeline to ledger, memory and model  |
| `src/config/`                  | The configuration file and its schema                                   |
| `src/domain/`                  | Pure logic: types, comparison, verdicts, test diffing, accepted changes |
| `src/pipeline/`                | Orchestration of one check or verification                              |
| `src/workspace/`               | Finding a library's entry files and instrumenting them                  |
| `src/sandbox/`                 | The only way third-party code is executed                               |
| `src/runner/`                  | Running tests and reading per-test results                              |
| `src/ledger/`                  | Storage of runs and contracts                                           |
| `src/memory/`                  | Shared memory over MCP                                                  |
| `src/investigator/`            | Optional model explanations                                             |
| `src/report/`                  | Terminal and pull request output                                        |
| `src/util/`                    | Safe filesystem access, process execution, redaction, escaping          |

`apps/web` is a Next.js dashboard that reads the ledger through the `callerproof/ledger` entry point.

## Low-level design

### Instrumentation

The recorder must not change behaviour, so it wraps at the library's boundary rather than rewriting
its code.

- **CommonJS:** a line is appended to each entry file that reassigns `module.exports` to a wrapper.
  `require` cycles and static export detection keep working.
- **ES modules:** exports cannot be reassigned, so the original file is renamed and replaced by a
  module that imports it and re-exports wrapped values. Export names are discovered by importing the
  original in the sandbox.

Functions and classes are wrapped in a `Proxy`; methods of exported classes are patched on the
prototype, and a function that a call returns is wrapped so that calling it is recorded too. Calls the library makes
to itself are not recorded. The consumer's tests are run once more
with the recorder in place, and if they behave differently the recording is discarded.

### Value encoding

Arguments must be rebuilt exactly, so `runtime/codec.cjs` has two modes. In **args** mode anything it
cannot reconstruct (a socket, an unknown class instance, a closure) makes the call unrecordable. In
**result** mode it describes values for comparison, including ones it could never rebuild. It covers
`undefined`, `NaN`, `-0`, `BigInt`, dates, regular expressions, maps, sets, typed arrays, errors,
registered symbols and a fixed list of global functions such as `encodeURIComponent`. Depth, node
count and string sizes are bounded.

Decoding never evaluates text.

### Stateful APIs

A method call is meaningless without its instance. The recorder remembers which record created each
object, and a method record points at it. Replay rebuilds the instance and repeats earlier calls on it
in order. The minimum history for one call (`historyOf`) is also what a reproduction script contains.

### The proof gate

For each recorded call, `pipeline/diff.ts` requires:

1. the baseline produces the same outcome twice;
2. when the baseline is the release the call was recorded on, that outcome equals the recorded one;
3. the candidate differs from it, identically, twice.

Calls with random or time-dependent results fail step 1 and are counted as not reproducible. Because
recorded outcomes are only ever compared against live ones, a wrong or forged record can cause a call
to be ignored but cannot manufacture a failure.

A call that hangs or takes the process down is noted as `timeout` or `crash`, and replay resumes with
the next one. A watchdog thread catches calls that block the event loop. A call that could not be
compared on the candidate makes its consumer inconclusive, never compatible.

### Comparing test runs

Tests run twice on the baseline. A test counts as **newly failing** only if it passed every baseline
run and fails on the candidate, confirmed by a second candidate run. Flaky and already-failing tests
are recorded separately. A test that passed before and does not run on the candidate, for example because the new code
exits the process, makes the consumer inconclusive.

### Verdicts

```text
newly failing test                          → broken
differing call                              → changed
could not be checked, or none replayed      → inconclusive
no call into the library was seen           → unexercised
otherwise                                   → compatible
```

The run takes the worst verdict among its consumers.

### Change identity

A change id is a hash of the library, entry, export, arguments, and both outcomes. It is stable across
runs and machines, so `callerproof.accepted.json` can refer to it, and it changes if the behaviour changes
again.

### Concurrency and limits

Consumers are checked in parallel (default 2), each in its own directory. Recording keeps at most 100
distinct calls per export (plus 200 that differ in shape) and 2,000 per consumer; reaching a limit is reported. A shared npm
cache makes later installs fast.

## Design decisions

Recorded as short [decision records](adr).
