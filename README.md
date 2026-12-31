# CallerProof

**Find out which consumers your library change breaks, before you merge it.**

[![CI](https://github.com/rishabh0049/CallerProof/actions/workflows/ci.yml/badge.svg)](https://github.com/rishabh0049/CallerProof/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A522.12-brightgreen.svg)

> With a sufficient number of users of an API, it does not matter what you promise in the contract:
> all observable behaviors of your system will be depended on by somebody.
>
> [Hyrum's Law](https://www.hyrumslaw.com/)

Your tests check what you meant to promise. Your users depend on what your code actually does. CallerProof
records the calls your consumers really make, replays them against your change, and shows each one
that now behaves differently, with a script that proves it.

For npm libraries written in JavaScript or TypeScript.

## A change that passes every test and still breaks production

A service sets its session cookie on `.example.com` so that every subdomain shares it, and falls back
to a host-only cookie if that ever fails:

```js
try {
  return cookie.serialize('session', token, { ...options, domain: '.example.com' });
} catch {
  return cookie.serialize('session', token, options); // better than a failed login
}
```

Upgrade `cookie` from 0.6.0 to 0.7.0 and its tests still pass. CallerProof reports this (the first
of two findings):

```text
2 of 4 consumers affected  cookie 0.6.0 → 0.7.0, 6.1s

  Changed        session-service     2 tests unchanged, 1 call replayed
  Compatible     preferences-api     3 tests unchanged, 3 calls replayed
  Broken         experiment-tracker  1 newly failing, 2 calls replayed
                   ✗ accepts the experiment names marketing uses
  Not exercised  status-page         1 test unchanged
                   its tests never use the library, so nothing was verified

Behaviour changes

  serialize now throws  1 call, session-service
    call    cookie.serialize("session", "abc123", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 604800, domain: ".example.com" })
    before  returns "session=abc123; Max-Age=604800; Domain=.example.com; Path=/; HttpOnly; Secure; SameSite=Lax"
    after   throws TypeError: option domain is invalid
    at      src/session.js:9
    id      73d818607afe3f6b  (reproduction verified on both versions)
```

The fallback swallows the error, so nothing fails: users would simply stop being signed in across
subdomains. [`cookie` 0.7.0](https://github.com/jshttp/cookie/releases/tag/v0.7.0) was released on
2 October 2024, and [0.7.1](https://github.com/jshttp/cookie/releases/tag/v0.7.1) followed the next
day to allow the leading dot again, because "some users expect this to work". Run the same example
against 0.7.1 (`callerproof check --candidate npm:0.7.1`) and that finding disappears.

The whole example is in [`examples/cookie-upgrade`](examples/cookie-upgrade). To see CallerProof on a pull request,
open [the demo repository's](https://github.com/rishabh0049/CallerProof-demo/pull/1): its own tests have nothing to
say, and the comment shows which consumers the change breaks.

## How it works

```mermaid
flowchart LR
    A[Consumer tests run<br/>against the current release] -->|record every call| B[Calls]
    B -->|replay twice on the old version| C{Reproducible?}
    C -->|no| X[Left out]
    C -->|yes| D[Replay twice on your change]
    D -->|same difference both times| E[Finding + reproduction script]
    B --> M[(Shared memory)]
    M -->|verify without consumer code| D
```

1. **Record.** Each consumer's own tests run with the library's entry files instrumented.
2. **Replay.** The recorded calls run against the current release and against your change.
3. **Prove.** A call counts only if the current release reproduces it twice, and is reported only if
   your change differs twice. Each distinct change gets a standalone script that passes on the old
   version and fails on the new one, where such a script can be written.
4. **Share.** The calls can be published to shared memory, so the next verification needs no consumer
   source, install or test run.

Verdicts come from running code. A language model, if you configure one, explains findings and
suggests extra inputs to try; it never decides whether something broke.

## Shared memory: verify without the consumer's code

A maintainer usually cannot read the code that depends on their library. With
[Meko](https://github.com/yugabyte/meko) as shared memory, consumers publish only _how they call it_,
and the maintainer verifies a change against that:

```sh
# in a consumer's repository
callerproof record --library your-library

# in the library's repository, on any machine
callerproof verify
```

| Kept in Meko   | What it is for                                                |
| -------------- | ------------------------------------------------------------- |
| Contracts      | The recorded calls, replayed to check a change in seconds     |
| Proven facts   | Confirmed breaks that any teammate or coding agent can search |
| Explanations   | A change is explained once, not on every run                  |
| Decision trace | What differed, each verdict, and why a change was accepted    |

Memory only suggests what to check: every contract is replayed locally before anything is concluded.
Both sides need `"memory": { "provider": "meko" }` in `callerproof.config.json`. See
[Shared memory](docs/memory.md).

## Dashboard

A read-only view of past runs and of which consumers use which export.

![A run in the dashboard: two of four consumers affected, with each change shown before and after](docs/images/dashboard-run.png)

```sh
cp .env.example .env    # set the two secrets
docker compose up -d    # http://localhost:3000
```

It shows the runs sent to its database, so it starts empty. [Dashboard](docs/dashboard.md) explains how
to send runs there, and how to view a local ledger without Docker.

## Quick start

Requirements: Node.js 22.12 or newer, npm, and a sandbox: Docker (recommended) or, on Linux,
[bubblewrap](https://github.com/containers/bubblewrap). On Windows, use WSL2.

CallerProof is not published to npm yet, so install it from source:

```sh
git clone https://github.com/rishabh0049/CallerProof.git
cd CallerProof
npm ci
npm run build:cli
npm install -g ./packages/callerproof   # puts "callerproof" on your PATH

cd examples/cookie-upgrade
callerproof doctor                      # checks Node, npm, git and the sandbox
callerproof check                       # exits 1: two consumers are affected
callerproof report -f markdown          # the same run, with its reproduction scripts
```

For your own library:

```sh
cd path/to/your-library
callerproof init your-org/web-app ../billing   # writes the configuration and a pull request workflow
callerproof check
```

```json
{
  "library": { "build": ["npm", "run", "build"], "baseline": "npm:latest" },
  "consumers": [
    { "name": "web-app", "source": { "git": "https://github.com/your-org/web-app.git" } },
    { "name": "billing", "source": { "path": "../billing" } }
  ]
}
```

A `path` source works wherever that directory exists. For CI, give consumers as `git` sources.

`check` exits with `0` when nothing changed, `1` when consumers are affected, and `2` when a consumer
could not be checked, or nothing at all was verified.

Meant a change in behaviour? Record why and commit the file, and it no longer fails the check. A test
that newly fails still does.

```sh
callerproof accept 73d818607afe3f6b --reason "RFC 6265 does not allow a leading dot"
```

## On every pull request

```yaml
name: CallerProof
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  consumers:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: rishabh0049/CallerProof@main # pin to a release tag or commit once you rely on it
```

The action comments on the pull request with what changed, who it affects and how to reproduce it.
It reads the configuration from the base branch, so a pull request cannot remove its own consumers
from the check. See [CI](docs/ci.md).

## For coding agents

`callerproof mcp` serves three tools over the Model Context Protocol: `who_depends_on` (before changing an
export), `verify_change` (after changing it) and `get_report`. See [MCP](docs/mcp.md).

## How it compares

| Approach                                                       | Tells you                                       | Misses                                                             |
| -------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| Your own test suite                                            | Whether what you promised still holds           | What people depend on without being promised                       |
| Running consumers' tests on your change (ecosystem CI, Crater) | Which consumers' tests fail                     | Changes their assertions do not look at, like the one above        |
| Consumer-driven contracts (Pact)                               | Whether a service still meets its contracts     | Consumers must write and maintain contracts; aimed at service APIs |
| Type and API surface diffs                                     | Which signatures changed                        | New behaviour behind an unchanged signature                        |
| **CallerProof**                                                | Which real calls behave differently, with proof | Calls that consumers' tests never make                             |

CallerProof runs consumers' tests too, so it reports what the second approach would, and then looks further.

## Security

CallerProof runs code it does not trust: other people's tests, their dependencies and the change under
review. All of it runs in a sandbox with no network (except while installing packages), no access to
your files or environment, and no capabilities. Recorded data is treated as hostile input. Details and
known limits are in the [threat model](docs/security/threat-model.md). Report vulnerabilities as
described in [SECURITY.md](SECURITY.md).

## Limitations

- It sees the calls consumers' tests make. A consumer with thin tests is only thinly checked, and one
  with no recorded call is reported as **Not exercised**, never as compatible.
- npm libraries in JavaScript or TypeScript only.
- Calls that cannot be rebuilt exactly (live sockets, streams, most class instances passed in) are
  skipped and counted.
- It finds accidental breakage. A library written to deceive the replayer can, because it runs in the
  same process.

The full list is in [Limitations](docs/limitations.md).

## Documentation

- [Getting started](docs/getting-started.md)
- [Configuration](docs/configuration.md)
- [Command line](docs/cli.md)
- [CI](docs/ci.md)
- [Shared memory](docs/memory.md)
- [MCP server](docs/mcp.md)
- [Dashboard](docs/dashboard.md)
- [Architecture](docs/architecture.md) and [decision records](docs/adr)
- [Extending CallerProof](docs/extending.md)
- [Threat model](docs/security/threat-model.md)
- [Limitations](docs/limitations.md)

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
