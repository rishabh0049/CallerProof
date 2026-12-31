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

To add to the code, read this page and then [Extending CallerProof](extending.md).

### Context

Who and what CallerProof talks to.

```mermaid
flowchart LR
    MAINT([Library maintainer]) -->|check a change| CP
    CONS([Consumer team]) -->|record what they use| CP
    AGENT([Coding agent]) -->|MCP| CP
    CP[CallerProof]
    CP --> REG[(npm registry and git)]
    CP -.optional.-> MEM[(Meko shared memory)]
    CP -.optional.-> DB[(PostgreSQL)]
    CP -.optional.-> LLM[(Model API)]
```

### Containers

What runs where. Everything that touches third-party code is inside the sandbox.

```mermaid
flowchart TB
    subgraph host[Your machine or CI runner: trusted]
        GHA[GitHub Action] --> CLI[Command line]
        CLI --> APP[Application: check, verify, record]
        MCP[MCP server] --> APP
        APP --> PIPE[Pipeline]
        APP --> LED[(Ledger)]
        DASH[Dashboard, read only] --> LED
    end
    subgraph box[Sandbox: Docker or bubblewrap, hostile code]
        RUN[installs, builds, consumer tests]
        REC[recorder and replayer: runtime/*.cjs]
    end
    PIPE -->|one port: Sandbox.run| box
    APP -.-> MEM[(Meko)]
    APP -.-> LLM[(Model)]
```

### Components

The folders of `packages/callerproof/src` and what each may import. All of them may use `util/`.
`test/unit/architecture.test.ts` fails if the code stops matching this.

```mermaid
flowchart TB
    ENTRY[cli, mcp, context.ts, app.ts, index.ts]
    ENTRY --> pipeline
    ENTRY --> ledger
    ENTRY --> memory
    ENTRY --> investigator
    ENTRY --> report
    investigator --> pipeline
    investigator --> memory
    pipeline --> workspace
    pipeline --> runner
    pipeline --> sandbox
    pipeline --> config
    workspace --> sandbox
    runner --> sandbox
    subgraph core[domain: pure rules, no dependencies on other folders]
        domain
    end
    config --> domain
    workspace --> domain
    runner --> domain
    pipeline --> domain
    ledger --> domain
    memory --> domain
    report --> domain
```

The entry points may import any folder; only the main arrows are drawn. The pipeline never imports
the ledger, memory or model, so none of them can change a result. Their failures become warnings, so
a finished check is never lost. The exceptions are `verify` and `record`, which fail if configured
shared memory cannot be reached: checking against part of the contracts would look like a pass, and a
record nobody receives would look shared.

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

## Verifying without consumer code

```mermaid
sequenceDiagram
    participant C as Consumer CI
    participant M as Shared memory or contract file
    participant L as Library CI
    participant S as Sandbox
    C->>C: callerproof record (tests run under the recorder)
    C->>M: publish the contract
    L->>M: read every consumer's contract
    L->>S: replay on the baseline and the candidate
    S-->>L: outcomes
    L->>L: same proof gate and verdicts as check
```

## Data model

`src/domain/types.ts`. A **contract** is what one consumer was seen to rely on. A **run** is one
check or verification. Both are versioned JSON (`callerproof.contract/v1`, `callerproof.run/v1`),
validated by `domain/schema.ts` when a contract is read from outside.

```mermaid
classDiagram
    class Contract {
        library
        libraryVersion
        consumer
        recordedAt
    }
    class CallRecord {
        entry
        kind
        path
        args
        outcome
        ref
    }
    class Run {
        library
        mode
        verdict
        warnings
    }
    class ConsumerResult {
        name
        verdict
        reasons
    }
    class Divergence {
        id
        kind
        severity
        before
        after
        repro
    }
    Contract "1" *-- "many" CallRecord
    CallRecord --> CallRecord : ref to the instance maker
    Run "1" *-- "many" ConsumerResult
    ConsumerResult "1" *-- "many" Divergence
    Divergence --> CallRecord : call
```

## Trust boundaries

```mermaid
flowchart LR
    subgraph untrusted[Untrusted input]
        CODE[consumers, dependencies, the change]
        REC[shared or handed-over contracts]
        ANS[model answers, recalled notes]
    end
    CODE -->|runs only in| SB[Sandbox]
    REC -->|schema checked, replayed| SB
    ANS -->|schema checked, shown as text| OUT[Report]
    SB -->|size limited, escaped| OUT
```

The controls behind each arrow are listed in the [threat model](security/threat-model.md).

## Source layout

| Path (`packages/callerproof/`) | Responsibility                                                          |
| ------------------------------ | ----------------------------------------------------------------------- |
| `runtime/`                     | Code that runs inside the sandbox: recorder, replayer, value codec      |
| `src/cli/`, `src/mcp/`         | The command line and the MCP server                                     |
| `src/context.ts`               | Loads the configuration and opens ledger and memory for both            |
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

Calls with random or time-dependent results fail step 1 and are counted as not reproducible. Recorded
outcomes are only ever compared against live ones, so a wrong record causes a call to be ignored
rather than reported. The arguments are still the record's choice: see the
[threat model](security/threat-model.md) for what a hostile record can do with them.

A call that hangs or takes the process down is noted as `timeout` or `crash`, and replay resumes with
the next one. A watchdog thread catches calls that block the event loop. A call that could not be
compared on the candidate makes its consumer inconclusive, never compatible.

### Comparing test runs

Tests run twice on the baseline. A test counts as **newly failing** only if it passed every baseline
run and fails on the candidate, confirmed by a second candidate run. Flaky and already-failing tests
are recorded separately. A test that passed before and does not run on the candidate, for example because the new code
exits the process, makes the consumer inconclusive.

### Verdicts

`domain/verdict.ts`, checked in this order for each consumer:

```mermaid
flowchart TD
    A{A test fails only on the new version?} -->|yes| BROKEN[broken]
    A -->|no| B{A breaking or changed difference, not accepted?}
    B -->|yes| CHANGED[changed]
    B -->|no| C{Could the consumer be tested?}
    C -->|no| INC[inconclusive]
    C -->|yes| D{A minor difference, not accepted?}
    D -->|yes| CHANGED
    D -->|no| E{A call not comparable, or recording unavailable?}
    E -->|yes| INC
    E -->|no| F{Was any call into the library replayed?}
    F -->|"no: there were calls to replay, or no tests ran"| INC
    F -->|"no: nothing was seen"| UNEX[unexercised]
    F -->|yes| OK[compatible]
```

The run takes the worst verdict among its consumers, ignoring `unexercised` ones unless all are.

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
