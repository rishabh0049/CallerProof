# Limitations

Know these before relying on a green result.

## What can be seen

- **Only exercised paths.** Calls are recorded while consumers' tests run. Code their tests do not
  reach is unchecked. A consumer whose tests never load the library is **Not exercised**.
- **Only rebuildable inputs.** Calls that take sockets, streams, open handles, most class instances or
  arbitrary callbacks are skipped. Skipped calls are counted in the JSON report.
- **Only observable results.** Return values, thrown errors, promise results, mutation of arguments and
  disappearing exports are compared. Files written, requests sent and timing are not.
- **Nondeterministic results are excluded.** Anything involving the clock or randomness fails to
  reproduce and is left out. A call that looks different is run several more times on both versions, so
  a result picked at random from a few is not mistaken for a change.
- **Functions returned by a call are not followed.** In `match(pattern)(url)` only `match` is compared.
  The same holds for builders made of getters, such as `chalk.red.bold`.
- **Some results are compared only partly.** A custom thenable is compared by its shape, not by what it
  resolves to, and a getter is never run. Of a class instance, only the public data it already had in
  the old version is compared: not private fields, names starting `_`, `$` or `~`, or new properties.
  Very large results are compared by digest, so a change is found but not shown.
- **Browser builds are recorded, not replayed.** When a test environment such as jsdom loads a different
  build from the one Node does, a call is compared only if Node's build answers it the same way.
- **Consumers that bundle the library** into a build before testing it cannot be recorded; only their
  tests are compared.
- **Recording limits:** 100 distinct calls per export and 2,000 per consumer.

## What is supported

- npm packages in JavaScript or TypeScript. TypeScript libraries need a `build` step.
- Consumers are installed with npm. A pnpm or Yarn project is installed from its `package.json`, so
  its lockfile is not used and `workspace:` dependencies do not resolve. A library linked by symlink,
  as in a monorepo, is not supported: each consumer needs an installed copy.
- Consumers whose dependencies need registry credentials cannot be installed: `.npmrc` is never copied into a
  sandbox.
- Per-test results for `node --test`, Jest, Vitest and Mocha. Other runners report pass or fail for
  the whole suite.
- Linux, macOS with Docker, and Windows through WSL2.

## Security

- **A deliberately malicious library can hide its changes.** The library under test runs in the same
  process as the replayer. CallerProof finds accidental breakage; it is not a supply chain scanner.
- **bubblewrap has no memory or process limits.** Use Docker for untrusted code.
- **Containers share the host kernel.** For code you actively distrust, use a disposable machine.
- **Install steps have network access**, because packages must be downloaded. Lifecycle scripts stay
  off unless you enable them.
