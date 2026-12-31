# Threat model

## What is protected

- The machine CallerProof runs on: its files, environment variables, credentials and network.
- The integrity of verdicts.
- Consumers' code and usage data.
- The people reading reports: maintainers, reviewers and coding agents.

## Trust boundaries

| Source                                 | Trusted? | Notes                                 |
| -------------------------------------- | -------- | ------------------------------------- |
| The person running CallerProof         | yes      |                                       |
| `callerproof.config.json`              | yes      | In CI it is read from the base branch |
| The library change under review        | no       | A pull request from anyone            |
| Consumers and their dependencies       | no       |                                       |
| Contracts and notes from shared memory | no       | Written by other people and agents    |
| Model output                           | no       |                                       |
| Requests to the dashboard              | no       |                                       |

## Threats and controls

### Running untrusted code

| Threat                                 | Control                                                                                                                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read host files or secrets             | Writable: the workspace, plus a package cache during installs when lifecycle scripts are off. Readable: also system directories and Node.js. No host environment passes in |
| Reach the network, exfiltrate          | No network during build, tests and replay                                                                                                                                  |
| Escalate privileges                    | All capabilities dropped, `no-new-privileges`, non-root user, read-only system directories                                                                                 |
| Exhaust resources                      | Timeouts; with Docker also memory, CPU and process limits                                                                                                                  |
| Run code during install                | Lifecycle scripts are off by default, and packing never runs them                                                                                                          |
| Turn isolation off from a pull request | No configuration setting disables the sandbox                                                                                                                              |
| Shell injection                        | No shell is used; commands are argument lists. Git allows only `https`, with hooks off                                                                                     |

### Files the sandbox leaves behind

Code in a workspace can plant symlinks, named pipes or huge files and wait for the host to use them.

- **Reads** refuse links and anything that is not a regular file, stay inside the workspace and are
  size limited.
- **Writes** remove whatever is at the destination and create a new file, so a link is never followed.
- **Writable mounts** must be real directories of the workspace.
- **Replays** each write to a new directory of their own, so code under test cannot prepare the place a
  later replay writes to.
- **Copies** of source trees drop links that lead outside, including through chains.
- `.env` files, `.npmrc`, `.netrc` and similar are never copied into a workspace.

### Integrity of verdicts

| Threat                                              | Control                                                                                                  |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| A forged contract reports a break that is not there | Recorded outcomes are compared with live ones, never reported                                            |
| A record loads other modules or evaluates text      | Entries are limited to the library; prototype paths and evaluators are refused; decoding never evaluates |
| A shared record forges results for local calls      | It never replaces a local record, and is replayed in a separate process                                  |
| Consumer tests forge recorded calls                 | Records are schema checked and limited to the library under test                                         |
| A model invents or hides a finding                  | Models cannot create, remove or grade findings                                                           |
| "Could not check" reads as success                  | Inconclusive and unexercised are separate verdicts; inconclusive fails the run                           |

A record's arguments are data, but a library that compiles strings into code (a template engine, an
expression evaluator) will run what a record passes to it, inside the sandbox. Such a record can forge
the results of its own replay, so it can report a change that is not there for the consumer it names.
It cannot reach a local record, which is replayed separately. Give write access to shared memory only
to people you would let change the repository, and never combine shared records with `--unsafe-host`.

### Output

Test names, error messages and arguments are attacker controlled.

- Terminals: escape sequences and bidirectional overrides are removed.
- Pull request comments: text is escaped or fenced so it cannot mention people, add links or forge
  sections.
- Coding agents: replies are labelled as data and size limited.
- Dashboard: React escaping plus a nonce-based content security policy.
- Model prompts: evidence is delimited and described as data. The model's answer is parsed against a
  schema and displayed as text.

### Secrets in usage data

Calls whose arguments or results look like credentials are dropped, not masked, before anything is
stored. Detection is pattern based and cannot be complete: treat ledgers and datapacks as sensitive.

Anyone who can write to your datapack can publish a newer record of a consumer that covers less. Records
on your machine are still replayed beside it, but in CI there may be none. Give write access only to people
you trust to decide what is checked.

### Shared memory key

A Meko Cloud key opens its owner's whole account, while the address it would be sent to sits in a file that any
branch can edit. The key goes only to loopback, to Meko Cloud, or to a host the user names in `MEKO_URL`, never
over plain HTTP to another machine, and redirects are refused.

### The dashboard

Read-only, checks the `Host` header (against DNS rebinding), accepts only `GET` and `HEAD`, compares
tokens in constant time, checks access again where data is read, and binds to loopback by default. The
container image listens on all interfaces, so it refuses to serve anything until a token is set.

### The GitHub Action

Runs on `pull_request`, never `pull_request_target`. Settings come from the base branch. Inputs reach
scripts through environment variables, not string interpolation. Workflow commands are switched off
while third-party text is printed. Actions it uses are pinned to commits; the workflow that `init` writes
refers to this action by branch, so pin it to a commit if you need to. With `private-consumers`, logs,
summary and comment carry counts only. That hides consumers from readers, not from the pull request's
author: their code runs inside each consumer's tests.

## Not defended against

- A library that deliberately fakes results: it shares a process with the replayer.
- A hostile `callerproof.config.json` on your own machine: it names the commands and the consumers. Treat
  it like a `package.json` script. When checking someone else's branch, use your own branch's configuration
  with `--config`.
- Escape through the kernel from bubblewrap, which allows nested user namespaces and filters no system
  calls.
- Kernel vulnerabilities reachable from a container or user namespace. Use a disposable machine for
  code you actively distrust.
- Malicious packages that act only when installed on a developer's machine by other tools.
- Network access during dependency installation.
- Denial of service against the dashboard; put a rate limiting proxy in front of it if exposed.
