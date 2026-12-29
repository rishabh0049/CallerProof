# Continuous integration

## GitHub Actions

Commit `callerproof.config.json` to the default branch first, then add:

```yaml
# .github/workflows/callerproof.yml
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
      - uses: rishabh0049/CallerProof@main
```

For a stronger supply chain, pin both actions to a commit SHA or a release tag.

### Inputs

| Input                | Default                   | Meaning                                         |
| -------------------- | ------------------------- | ----------------------------------------------- |
| `config`             | `callerproof.config.json` | Read from the base branch                       |
| `library`            | `.`                       | Library directory, for monorepos                |
| `fail-on`            | `changed`                 | `broken`, `changed` or `never`                  |
| `allow-inconclusive` | `false`                   | Pass even when a consumer could not be verified |
| `comment`            | `true`                    | Post the result on the pull request             |
| `upload-report`      | `true`                    | Upload the full JSON result as an artifact      |
| `private-consumers`  | `false`                   | Publish counts only, and upload nothing         |
| `github-token`       | the workflow token        | Used for the comment                            |

The `exit-code` output is `0`, `1` or `2`, as for the command line. The action uses Node.js 24 and
needs a Linux runner.

The comment shows each difference and, for a newly failing test, the end of its output. In a monorepo, use the
action once per library with its own `library` and `config`; each gets its own comment and report.

### What it compares

The baseline is the library at the pull request's base commit; the candidate is the pull request. Both
are built with the `library.build` command from your configuration.

Only the repository is checked out, so a consumer given as a `path` outside it does not exist on the
runner. Use `git` sources in CI.

The configuration comes from the base branch, so a pull request cannot remove a consumer or change how
it is tested. `callerproof.accepted.json` comes from the pull request, so accepting a change is visible in
the diff and needs the same review as the code.

### Private consumers

The action fetches git consumers with the runner's git configuration. Give it a token that can read
them, and nothing else:

```yaml
- env:
    TOKEN: ${{ secrets.CONSUMER_READ_TOKEN }}
  run: |
    git config --global \
      url."https://x-access-token:${TOKEN}@github.com/your-org/".insteadOf \
      "https://github.com/your-org/"
```

Code in the sandbox cannot see the token. A report quotes consumer names, arguments, file paths and test
names, all visible to anyone who can read your workflow runs. If your library is public and a consumer
is not, set:

```yaml
- uses: rishabh0049/CallerProof@main
  with:
    private-consumers: true
```

The log, job summary and comment then say only how many consumers are affected, and nothing is uploaded.
Run `callerproof check` on your own machine for the details.

### Keys for shared memory, a model or PostgreSQL

Pass them to the step as environment variables, from secrets. They are read by CallerProof and never
passed into the sandbox. For a Meko server of your own, also set `MEKO_URL`:

```yaml
- uses: rishabh0049/CallerProof@main
  env:
    MEKO_API_KEY: ${{ secrets.MEKO_API_KEY }}
    CALLERPROOF_LLM_API_KEY: ${{ secrets.LLM_API_KEY }}
    DATABASE_URL: ${{ secrets.CALLERPROOF_DATABASE_URL }}
```

`CALLERPROOF_LLM_API_KEY` works with every model provider. Meko must be reachable from the runner.

### Pull requests from forks

Fork pull requests get a read-only token, so the comment is skipped with a warning; the job summary and
exit status still work. Keep the `pull_request` trigger. **Do not switch to `pull_request_target`**:
it would run the fork's code with access to your secrets.

## Other CI systems

Any runner with Node.js and Docker works:

```sh
git worktree add --detach /tmp/base "$BASE_SHA"
# Changes accepted in this pull request count; everything else comes from the base.
if [ -f callerproof.accepted.json ]; then cp callerproof.accepted.json /tmp/base/; fi
callerproof check --config /tmp/base/callerproof.config.json \
  --library "$PWD" --baseline "path:/tmp/base" \
  --markdown callerproof.md --json callerproof.json
```

Against the latest release on npm, a plain `callerproof check` is enough.
