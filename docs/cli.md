# Command line

```text
callerproof <command> [options]
```

| Command                              | What it does                                           |
| ------------------------------------ | ------------------------------------------------------ |
| [`check`](#check)                    | Run every consumer against your change                 |
| [`verify`](#verify)                  | Replay recorded usage against your change, in seconds  |
| [`record`](#record)                  | In a consumer project, record how it uses a dependency |
| [`surface`](#surface)                | Show which exports each consumer depends on            |
| [`runs`, `report`](#runs-and-report) | List and reprint past runs                             |
| [`accept`](#accept)                  | Mark changes as intended                               |
| [`init`](#init)                      | Set up a library: configuration and pull request check |
| [`doctor`](#doctor)                  | Check this machine                                     |
| [`mcp`](mcp.md)                      | Serve CallerProof to coding agents                     |

## Exit status

| Code | Meaning                                                             |
| ---- | ------------------------------------------------------------------- |
| `0`  | No change found (or `--fail-on never`)                              |
| `1`  | Consumers are affected                                              |
| `2`  | Something could not be verified, or the command was wrong or failed |

A run exits with `2` if any consumer is inconclusive, or if nothing was verified at all. One consumer
with no recorded call (**Not exercised**) does not fail a run that verified others.

`--allow-inconclusive` turns "could not be verified" into success. Use it only when you have decided
that a partial check is acceptable.

## `check`

Installs each consumer, runs its tests on the current release and on your change, records the calls it
makes, and replays them.

```sh
callerproof check
callerproof check --consumer web-app cli
callerproof check --candidate npm:2.0.0-rc.1 --baseline npm:1.9.0
```

| Option                  | Meaning                                                              |
| ----------------------- | -------------------------------------------------------------------- |
| `-c, --config <file>`   | Configuration file                                                   |
| `--consumer <name...>`  | Only these consumers                                                 |
| `--library <dir>`       | Library working copy                                                 |
| `--baseline <spec>`     | `npm:<version>` or `path:<dir>`                                      |
| `--candidate <spec>`    | Compare a release instead of the working copy                        |
| `-f, --format <format>` | `terminal` (default), `json` or `markdown`                           |
| `-o, --output <file>`   | Write the report to a file instead of printing it                    |
| `--markdown <file>`     | Also write a pull request comment                                    |
| `--json <file>`         | Also write the full result                                           |
| `--fail-on <level>`     | `broken`, `changed` (default) or `never`                             |
| `--allow-inconclusive`  | Do not fail on what could not be verified                            |
| `--keep-workspace`      | Keep the temporary directory                                         |
| `--unsafe-host`         | No sandbox. Only for code you trust, on a machine you can throw away |
| `-q, --quiet`           | No progress messages                                                 |

`--fail-on broken` fails only when a test fails. Behaviour changes that no test notices are still
reported.

## `verify`

Replays contracts (calls recorded earlier by `check` or `record`) against your change. It installs
only the two library versions, so it takes seconds.

```sh
callerproof verify
callerproof verify --contract billing.contract.json
```

Takes the options of `check`, without `--consumer`, plus `--contract <file...>`. Contracts come from
the local ledger, shared memory and the named files. A file named with `--contract` always counts;
otherwise the newest per consumer wins, and you are told when a shared record with fewer calls replaces
a local one.

Only consumers with a contract are checked. One that has never been recorded does not appear at all, so
compare the list in the report with the consumers you expect.

It also fails if a consumer has a record and none of its records can be read.

If shared memory is configured and cannot be reached, `verify` fails: checking against part of the
contracts would look like a pass.

## `record`

Run in a consumer project. Runs its tests with the dependency instrumented and saves the calls that
replay reliably.

```sh
callerproof record --library cookie
callerproof record --library cookie --revision "$(git rev-parse --short HEAD)" -- npm run test:unit
callerproof record --library cookie --output cookie.contract.json
```

| Option                    | Meaning                                       |
| ------------------------- | --------------------------------------------- |
| `-l, --library <package>` | The dependency to record (required)           |
| `--dir <dir>`             | Consumer project, default `.`                 |
| `--name <name>`           | Consumer name, default the package name       |
| `--revision <id>`         | Commit or build id to store with the contract |
| `-o, --output <file>`     | Also write the contract to a file             |
| `-c, --config <file>`     | Configuration (for shared memory and sandbox) |
| `--unsafe-host`           | Run the tests with no sandbox                 |
| `-q, --quiet`             | No progress messages                          |

## `surface`

Which exports each consumer calls, and how often, from recorded contracts.

```sh
callerproof surface
callerproof surface --json
```

## `runs` and `report`

```sh
callerproof runs
callerproof report                        # the latest run
callerproof report <run-id> -f markdown
```

## `accept`

```sh
callerproof accept 73d818607afe3f6b ff0e8fecd52121c7 --reason "Follows RFC 6265"
```

Writes `callerproof.accepted.json`. A reason is required. An accepted behaviour change no longer fails
the check; reports list it separately with its reason. A test that newly fails is not covered: it still
fails the check.

The id must come from one of the recent runs on this machine, so that a typing mistake is not recorded as
a decision. For an id copied from CI, on a machine that has not seen that change, add `--force`.

## `init`

```sh
callerproof init your-org/web-app your-org/billing ../cli
```

Run it in the library's directory. Each consumer is a directory, an `https://` git URL, or `owner/repository` on
GitHub. It writes `callerproof.config.json`, adds `.callerproof/` to `.gitignore` and, inside a git repository, adds
`.github/workflows/callerproof.yml`. With no consumers it writes a placeholder for you to replace. It never
overwrites an existing file.

| Option          | Meaning                                |
| --------------- | -------------------------------------- |
| `--no-workflow` | Do not add the GitHub Actions workflow |

## `doctor`

```sh
callerproof doctor
callerproof doctor --llm    # also send one small request to the configured model
```
