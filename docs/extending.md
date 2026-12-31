# Extending CallerProof

Read [Architecture](architecture.md) first, then set up as in [Contributing](../CONTRIBUTING.md).
Paths below are under `packages/callerproof/`.

## Where to start reading

1. `src/domain/types.ts`: the words the rest of the code uses.
2. `src/pipeline/check.ts`: one check from start to end.
3. `src/pipeline/diff.ts`: the proof gate, which decides what counts as a change.
4. `runtime/capture.cjs` and `runtime/replay.cjs`: what runs inside the sandbox.

## While you work

```sh
npm run build:cli                                   # the command line tests use the build
npx vitest run packages/callerproof/test/unit       # seconds, no sandbox
npx vitest run -t "brackets"                        # one test by name
cd examples/cookie-upgrade                          # a real run; exits 1, consumers are affected
CALLERPROOF_LOG=debug node ../../packages/callerproof/dist/cli/main.js check
```

`check --keep-workspace` keeps the sandbox directories, to see what was installed and recorded.

## Common changes

Each row is the full list of places to touch. TypeScript reports most of the ones you miss.

| To add                   | Implement                                              | Register                                                                                                                                                           | Test in                        |
| ------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| A test report format     | A parser in `src/runner/report.ts`                     | `withReporter` and `runTests` in `src/runner/run-tests.ts`; `report` in `src/config/config.ts`; `TestRun.format` and `TestSummary.format` in `src/domain/types.ts` | `test/unit`                    |
| A sandbox                | `Sandbox` (`src/sandbox/sandbox.ts`)                   | `createSandbox` in `src/sandbox/select.ts`; `SandboxKind`; `sandbox.kind` in the config                                                                            | `test/security`, all of it     |
| A ledger                 | `Ledger` (`src/ledger/ledger.ts`)                      | `openLedger` in `src/app.ts`; `ledger.kind` in the config                                                                                                          | `test/unit/storage.test.ts`    |
| A shared memory provider | `Memory` (`src/memory/memory.ts`)                      | `openMemory` in `src/app.ts`; `memory.provider` in the config                                                                                                      | `test/unit/memory.test.ts`     |
| A model provider         | `ModelClient` (`src/investigator/model.ts`)            | `createModelClient` there; `investigator.provider` in the config                                                                                                   | `test/unit/network.test.ts`    |
| A value type to record   | `encode` and `decode` in `runtime/codec.cjs`           | `DATA_TAGS` in `src/domain/compare.ts` if library objects hold it                                                                                                  | `test/unit/codec.test.ts`      |
| A kind of change         | `classify` and `severityOf` in `src/domain/compare.ts` | `ChangeKind` in `src/domain/types.ts`                                                                                                                              | `test/unit/compare.test.ts`    |
| A command or MCP tool    | `src/cli/main.ts` or `src/mcp/server.ts`               | [CLI](cli.md) or [MCP](mcp.md)                                                                                                                                     | `test/integration/cli.test.ts` |

A new configuration field also goes into [Configuration](configuration.md).

## Rules that are easy to miss

- `runtime/*.cjs` has no dependencies and runs inside projects you have never seen. Recording must not
  change what the library does.
- Anything that cannot be compared must reach the verdict. Never let it read as `compatible`.
- A new import between folders has to be allowed in `test/unit/architecture.test.ts`.
