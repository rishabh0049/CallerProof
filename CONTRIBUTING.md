# Contributing

Thank you for helping. For anything larger than a fix, open an issue first so we can agree on the
approach. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

New to the code? Read [Architecture](docs/architecture.md), then [Extending](docs/extending.md).

## Set up

You need Node.js 22.12 or newer and Docker or bubblewrap.

```sh
git clone https://github.com/rishabh0049/CallerProof.git
cd CallerProof
npm ci
npm run check    # lint, types, build and tests
```

| Command                    | What it runs                                     |
| -------------------------- | ------------------------------------------------ |
| `npm run lint` / `format`  | Biome                                            |
| `npm run typecheck`        | TypeScript, both workspaces                      |
| `npm run test:unit`        | Fast tests, no network or sandbox                |
| `npm run test:integration` | Real sandboxes and real npm installs             |
| `npm run test:security`    | Attacks by hostile code against the real sandbox |
| `npm run test:coverage`    | All of the above with coverage                   |
| `npm run test:e2e`         | The dashboard in a browser                       |

The integration and security tests are skipped when no sandbox works, so check that they ran.

PostgreSQL tests run when `CALLERPROOF_TEST_DATABASE_URL` points at an empty database you can write to:

```sh
docker run --rm -d -p 127.0.0.1:5439:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:19-bookworm
CALLERPROOF_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5439/postgres npm run test:integration
```

For the browser tests, once: `npm run build && npx playwright install chromium`.

## Rules that keep it safe

1. Third-party code runs only through `Sandbox.run`.
2. Read workspaces with `readUntrusted` and `listUntrusted`; write them with `writeUntrusted`.
3. Never build a shell command string.
4. Anything from third-party code is escaped before it is shown.
5. A new way to "not check" something must show up in the verdict.

A change to any of these areas needs a test in `packages/callerproof/test/security` or a unit test that
tries to break it.

## Commits and pull requests

Keep each pull request to one change, and describe why it is needed. Commit subjects follow
[Conventional Commits](https://www.conventionalcommits.org/): `fix: ...`, `feat: ...`, `docs: ...`.

## Code

- TypeScript, strict. Small modules with one job; comments explain why, not what.
- `runtime/*.cjs` runs inside the sandbox against arbitrary projects: no dependencies.
- Add a test that fails without your change.
- Update the documentation and `CHANGELOG.md` when users can tell the difference.

## Releases

Once, before the first automated release: npm only accepts a trusted publisher for a package that
exists, so publish the first version by hand (`npm publish -w callerproof --access public`), then set up
[trusted publishing](https://docs.npmjs.com/trusted-publishers) on npmjs.com for this repository,
`release.yml` and the `npm` environment.

1. Update the version and `CHANGELOG.md`.
2. Publish a GitHub release tagged `v<version>`. The release workflow checks the tag and publishes to npm.
