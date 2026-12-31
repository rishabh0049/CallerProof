# Configuration

CallerProof reads `callerproof.config.json` from the current directory, or the file named with `--config`.
Relative paths in it are resolved from the directory the file is in. Unknown keys are errors, so a
typo cannot silently change what is checked.

The JSON schema is in [`packages/callerproof/schema.json`](../packages/callerproof/schema.json).

## Full example

```jsonc
{
  "library": {
    "path": ".",
    "build": ["npm", "run", "build"],
    "baseline": "npm:latest"
  },
  "consumers": [
    {
      "name": "web-app",
      "source": {
        "git": "https://github.com/your-org/web-app.git",
        "ref": "main",
        "dir": "frontend"
      },
      "build": ["npm", "run", "build"],
      "test": ["npm", "test"],
      "env": { "NODE_ENV": "test" }
    }
  ],
  "runs": { "baseline": 2, "concurrency": 2 },
  "sandbox": { "kind": "auto", "timeoutSeconds": 600 },
  "memory": { "provider": "meko" },
  "investigator": { "provider": "gemini" },
  "ledger": { "kind": "file" }
}
```

## `library`

| Key         | Default             | Meaning                                                               |
| ----------- | ------------------- | --------------------------------------------------------------------- |
| `path`      | `"."`               | The working copy under test                                           |
| `name`      | from `package.json` | Needed only where there is no working copy                            |
| `build`     | none                | Command run before packing, as a list of arguments                    |
| `baseline`  | `"npm:latest"`      | What to compare against: `npm:<version or tag>` or `path:<directory>` |
| `candidate` | working copy        | Compare a published release instead, for example to vet an upgrade    |

Commands are argument lists, not shell strings. `["npm", "run", "build"]` works;
`"npm run build && ..."` does not.

## `consumers[]`

| Key      | Default           | Meaning                                                            |
| -------- | ----------------- | ------------------------------------------------------------------ |
| `name`   | required          | Letters, digits, `.`, `_`, `-`, `@`, `/`; starts alphanumeric      |
| `source` | required          | `{ "path": "..." }` or `{ "git": "https://...", "ref", "dir" }`    |
| `build`  | none              | Run after install, before tests                                    |
| `test`   | `["npm", "test"]` | The test command                                                   |
| `report` | `"auto"`          | `auto`, `tap`, `jest-json` or `exit-code`                          |
| `env`    | `{}`              | Variables for build and tests, named `A-Z`, `0-9`, `_`. No secrets |

Names must be unique and cannot start with `@`, so use `acme/web` rather than `@acme/web`.

Git sources must be `https` URLs without credentials in them. Private repositories use your git
credential helper.

With `report: "auto"`, CallerProof recognises `node --test`, Jest, Vitest and Mocha and gets a result per
test. For anything else it uses the exit status, unless you say what the command prints.

Files that are never copied into a sandbox: `node_modules`, `.git`, `.callerproof`, `.env` and `.env.*`
(except `.env.example`), `.envrc`, `env.json`, `.npmrc` (and `.npmrc.*`), `.yarnrc`, `.yarnrc.yml`, `.netrc`, `_netrc`,
`.pypirc`, `.git-credentials`, `.aws`, `.ssh`, and symlinks that leave the project. Case is ignored.

## `runs`

| Key           | Default | Meaning                                                        |
| ------------- | ------- | -------------------------------------------------------------- |
| `baseline`    | `2`     | Test runs on the current release, to spot flaky tests (1 to 5) |
| `concurrency` | `2`     | Consumers checked at once (1 to 8)                             |

## `sandbox`

| Key              | Default                   | Meaning                                                  |
| ---------------- | ------------------------- | -------------------------------------------------------- |
| `kind`           | `"auto"`                  | `auto`, `docker` or `bwrap`                              |
| `image`          | `"node:24-bookworm-slim"` | Docker image for installs, tests and replays             |
| `memoryMb`       | `2048`                    | Docker memory limit; also the Node heap under bubblewrap |
| `cpus`           | `2`                       | Docker CPU limit                                         |
| `timeoutSeconds` | `600`                     | Per install, build or test command                       |
| `installScripts` | `false`                   | Run npm lifecycle scripts while installing               |
| `registry`       | npm default               | An `https` registry URL                                  |

There is deliberately no file setting for running without a sandbox. See `--unsafe-host` in the
[command line reference](cli.md).

Turn `installScripts` on only if a consumer needs it (native modules, for instance). It lets package
scripts run during installation, which has network access. CallerProof then stops sharing its package cache
between runs.

## `memory`

| Key        | Default                       | Meaning                          |
| ---------- | ----------------------------- | -------------------------------- |
| `provider` | `"none"`                      | `none` or `meko`                 |
| `url`      | `"http://127.0.0.1:7777/mcp"` | Meko MCP endpoint                |
| `datapack` | server default                | Datapack to share with your team |

The key is read from `MEKO_API_KEY`. It is sent only to this machine, to Meko Cloud (`mcp.mekodata.ai`), or to
the server named in `MEKO_URL`, which also overrides `url`. A configuration file alone cannot direct your key
elsewhere. See [Shared memory](memory.md).

## `investigator`

Optional explanations of findings.

| Key          | Default          | Meaning                                                     |
| ------------ | ---------------- | ----------------------------------------------------------- |
| `provider`   | `"none"`         | `none`, `gemini`, `anthropic` or `openai-compatible`        |
| `model`      | see below        | Required for `openai-compatible`                            |
| `baseUrl`    | provider default | For proxies and local servers such as Ollama                |
| `maxCalls`   | `10`             | Most model requests in one run (1 to 100)                   |
| `sendSource` | `false`          | Also send the consumer's source lines around each call site |

The default models are `gemini-3.8-flash` and `claude-opus-5-6`.

Keys come from the environment, never from the file:

| Provider            | Variables                                                                            |
| ------------------- | ------------------------------------------------------------------------------------ |
| `gemini`            | `CALLERPROOF_LLM_API_KEY` or `GEMINI_API_KEY`                                        |
| `anthropic`         | `CALLERPROOF_LLM_API_KEY` or `ANTHROPIC_API_KEY`, or a profile from `ant auth login` |
| `openai-compatible` | `CALLERPROOF_LLM_API_KEY` or `OPENAI_API_KEY`; none needed for a local server        |

A remote `baseUrl` receives a key only when `CALLERPROOF_LLM_BASE_URL` in your environment names the same
address, because the file it comes from can be edited by any branch.

A provider's own variable is only sent to that provider. With `baseUrl` set, only
`CALLERPROOF_LLM_API_KEY` is used (Anthropic requires it), and a key is never sent over plain HTTP to
another machine.

With a provider set, the recorded arguments and results of each changed call are sent to it. Values
that look like secrets are removed before anything is recorded. Leave the provider as `none` if usage
data must not leave your machine.

## `ledger`

| Key    | Default          | Meaning                       |
| ------ | ---------------- | ----------------------------- |
| `kind` | `"file"`         | `file` or `postgres`          |
| `dir`  | `".callerproof"` | Directory for the file ledger |

The PostgreSQL ledger reads `DATABASE_URL` and creates its tables on first use.

## `callerproof.accepted.json`

Written by `callerproof accept`, next to the configuration file. Commit it: it is the reviewed record of
which changes are intended and why. An id covers one exact behaviour change for one exact input, so a
later, different change to the same call is reported again.

## Environment variables

| Variable          | Meaning                                                |
| ----------------- | ------------------------------------------------------ |
| `DATABASE_URL`    | PostgreSQL ledger                                      |
| `MEKO_API_KEY`    | Shared memory                                          |
| `MEKO_URL`        | A Meko server of your own; overrides `memory.url`      |
| `CALLERPROOF_LOG` | `silent`, `error`, `warn`, `info` (default) or `debug` |
| `NO_COLOR`        | Disable colour                                         |
| `FORCE_COLOR`     | Colour even when not writing to a terminal             |

The dashboard has its own, listed in [Dashboard](dashboard.md).
