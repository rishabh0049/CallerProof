# Getting started

## 1. Check your machine

You need Node.js 22.12 or newer, npm, and one of two sandboxes:

| Sandbox    | Platforms                  | Memory and process limits |
| ---------- | -------------------------- | ------------------------- |
| Docker     | Linux, macOS, Windows/WSL2 | yes                       |
| bubblewrap | Linux                      | no                        |

Docker is used when it answers. Otherwise CallerProof falls back to bubblewrap and says so.

```sh
# Ubuntu and Debian
sudo apt-get install bubblewrap
```

Ubuntu 23.10 and newer block unprivileged user namespaces through AppArmor, which bubblewrap needs.
Use Docker there, or allow them with
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.

## 2. Install

```sh
git clone https://github.com/rishabh0049/CallerProof.git
cd CallerProof
npm ci
npm run build:cli
npm install -g ./packages/callerproof
callerproof doctor
```

`doctor` prints `ok`, `warn` or `FAIL` for Node, npm, git, the sandbox, the ledger, shared memory and
the model, and exits with an error on any `FAIL`. A check cannot run without Node, npm and a sandbox. It
still runs without shared memory, and adds a warning.

## 3. Try the example

```sh
cd examples/cookie-upgrade
callerproof check
```

The first run downloads packages and takes longer. It should report two of four consumers affected and
exit with status 1.

## 4. Use it on your library

In the directory you publish from, naming the repositories that use it:

```sh
callerproof init your-org/web-app ../cli
```

This writes `callerproof.config.json`, adds `.callerproof/` to `.gitignore` and adds a GitHub Actions workflow that
checks every pull request. Edit the configuration to set what `init` cannot guess. Each consumer needs a `package.json` that depends on your library and a test command:

```json
{
  "library": { "build": ["npm", "run", "build"] },
  "consumers": [
    {
      "name": "web-app",
      "source": { "git": "https://github.com/your-org/web-app.git", "ref": "main" }
    },
    { "name": "cli", "source": { "path": "../cli" }, "test": ["npm", "run", "test:unit"] }
  ]
}
```

Then run `callerproof check`. By default it compares your working copy with the latest release on npm.
A `path` source works wherever that directory exists; for CI, use `git` sources.

## Reading the result

| Verdict       | Meaning                                                           |
| ------------- | ----------------------------------------------------------------- |
| Broken        | A test passes on the current release and fails with your change   |
| Changed       | A recorded call behaves differently, even though tests still pass |
| Inconclusive  | The consumer could not be checked; the reason is shown            |
| Not exercised | No call from it into your library was seen                        |
| Compatible    | Tests pass as before and every replayed call behaves the same     |

Passing tests alone are never **Compatible**: at least one call has to be compared. When calls were seen and none
could be replayed, the consumer is **Inconclusive**.

Tests that already fail on the current release, or that fail only sometimes, do not count against your
change. The JSON result lists them.

## When a consumer is inconclusive

| Message                          | What to do                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `Installing the consumer failed` | Run the same install locally. CallerProof does not run install scripts unless `sandbox.installScripts` is `true` |
| `its build fails`                | Check the consumer's `build` command                                                                             |
| `it does not install <library>`  | The consumer does not depend on the library                                                                      |
| Tests time out                   | Raise `sandbox.timeoutSeconds`                                                                                   |
| Tests need a database or network | Tests run with no network. Point `test` at the tests that do not need one                                        |

`--keep-workspace` leaves the temporary directory in place so you can look.

## Next

- [Configuration](configuration.md)
- [Run it on pull requests](ci.md)
- [Share usage between teams](memory.md)
