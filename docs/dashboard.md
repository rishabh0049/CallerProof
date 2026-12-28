# Dashboard

A read-only web view of the ledger: past runs, each change with its evidence and reproduction script,
and a matrix of which consumers use which export.

![The list of runs](images/dashboard-runs.png)

![The dependency matrix](images/dashboard-dependencies.png)

It follows your system's light or dark setting:

![A run in dark mode](images/dashboard-run-dark.png)

## Run it from the repository

```sh
npm ci
npm run build
CALLERPROOF_LEDGER_DIR=examples/cookie-upgrade/.callerproof npm run start -w callerproof-web
```

It listens on `http://127.0.0.1:3000`.

## Run it with PostgreSQL

```sh
cp .env.example .env      # set POSTGRES_PASSWORD and CALLERPROOF_DASHBOARD_TOKEN
docker compose up -d
```

Open `http://localhost:3000`. The browser asks for a user name and password: any name, and the token
as the password.

To send runs there, set the ledger in your library's `callerproof.config.json`:

```json
{ "ledger": { "kind": "postgres" } }
```

and export `DATABASE_URL=postgres://callerproof:<password>@127.0.0.1:5433/callerproof` where you run CallerProof.

## Settings

| Variable                      | Default                     | Meaning                                         |
| ----------------------------- | --------------------------- | ----------------------------------------------- |
| `DATABASE_URL`                | unset                       | Read from PostgreSQL                            |
| `CALLERPROOF_LEDGER_DIR`      | `.callerproof`              | Read from files, when `DATABASE_URL` is unset   |
| `CALLERPROOF_DASHBOARD_TOKEN` | unset                       | Require this token (Basic password or `Bearer`) |
| `CALLERPROOF_DASHBOARD_HOSTS` | `localhost,127.0.0.1,[::1]` | Host names it answers to                        |
| `CALLERPROOF_REQUIRE_TOKEN`   | set in the container image  | Serve nothing until a token is set              |

With Docker Compose, `CALLERPROOF_DASHBOARD_PORT` (default `3000`) and `CALLERPROOF_DB_PORT` (default
`5433`) change the ports published on your machine.

## Exposing it

The dashboard shows recorded arguments from your consumers. Before putting it anywhere but your own
machine:

- set `CALLERPROOF_DASHBOARD_TOKEN` to a long random value;
- terminate TLS in front of it, since Basic authentication is readable without it;
- add its public name to `CALLERPROOF_DASHBOARD_HOSTS`;
- add rate limiting at the proxy; the dashboard has none of its own.

Only `GET` and `HEAD` are accepted. Pages are sent with a nonce-based content security policy and are
not cached. `/healthz` answers without authentication and returns no data.
