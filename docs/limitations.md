# Limitations

Know these before relying on a green result.

## What can be seen

- **Only exercised paths.** Calls are recorded while consumers' tests run. Code their tests do not
  reach is unchecked. A consumer whose tests never load the library is **Not exercised**.
- **Only rebuildable inputs.** Calls that take sockets, streams, open handles, most class instances or
  arbitrary callbacks are skipped. The verdict says so, and if no call could be replayed it is **Inconclusive**.
- **Only observable results.** Return values, thrown errors, promise results, mutation of arguments and
  disappearing exports are compared. Files written, requests sent and timing are not.
- **Nondeterministic results are excluded.** Anything involving the clock or randomness fails to
  reproduce and is left out. A call that looks different is run several more times on both versions, so
  a result picked at random from a few is not mistaken for a change.
- **Returned functions are only partly followed.** Calling a function that a call returned (a compiled template, a
  matcher) is compared. Its properties and methods are not, as in `$('p').text()` after `cheerio.load`, and class-like
  functions are left alone. Builders made of getters, such as `chalk.red.bold`, are not followed.
- **Some results are compared only partly.** A custom thenable is compared by its shape, not by what it
  resolves to, and a getter is never run. Of a class instance, only the public data it already had in
  the old version is compared: not private fields, names starting `_`, `$` or `~`, new properties, or
  other objects it holds. A field that became a getter is taken to be unchanged.
  Properties added to an error, at any depth, are ignored. Very large results are compared by digest, so a change is found but not shown.
- **State a call leaves behind is not compared**, such as `ajv.errors` or `validate.errors` after a validation that
  returns `false` on both versions.
- **Returned functions** are followed, with two gaps: one handed back by two different calls is
  recorded against the first, and a bound function is not followed.
- **Error details named like per-run data** (`timestamp`, `requestId`, `traceId`) are not compared.
- **A consumer with no recorded call** is **Not exercised**, however many tests pass.
- **Browser builds are recorded, not replayed.** When a test environment such as jsdom loads a different
  build from the one Node does, a call is compared only if Node's build answers it the same way.
- **Consumers that bundle the library** into a build before testing it cannot be recorded, so they are never
  reported as **Compatible**.
- **Recording limits:** 100 distinct calls per export, plus 200 more that differ in shape (option names, value
  types), and 2,000 per consumer. Past that the report says "recording limit reached".

## What is supported

- npm packages in JavaScript or TypeScript. TypeScript libraries need a `build` step.
- Consumers are installed with npm. A pnpm or Yarn project is installed from its `package.json`, so
  its lockfile is not used. `workspace:` and `catalog:` dependencies are not supported. A library linked by symlink,
  as in a monorepo, is not supported: each consumer needs an installed copy.
- Consumers whose dependencies need registry credentials cannot be installed: `.npmrc` is never copied into a
  sandbox.
- Per-test results for `node --test`, Jest, Vitest and Mocha. Other runners report pass or fail for
  the whole suite.
- Only the library's own directory is copied into the sandbox, so a build that reads files above it, such as a
  monorepo's `tsconfig.base.json`, fails.
- A suite without test names (a plain script) that is ended early by `process.exit(0)` counts as passing.
- Linux, macOS with Docker, and Windows through WSL2.

## Security

- **A deliberately malicious library can hide its changes.** The library under test runs in the same
  process as the replayer. CallerProof finds accidental breakage; it is not a supply chain scanner.
- **bubblewrap has no memory or process limits.** Use Docker for untrusted code.
- **Containers share the host kernel.** For code you actively distrust, use a disposable machine.
- **Install steps have network access**, because packages must be downloaded. Lifecycle scripts stay
  off unless you enable them.
