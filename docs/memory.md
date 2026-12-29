# Shared memory

[Meko](https://github.com/yugabyte/meko) is the context layer that teammates, CI and coding agents
share. It is optional: without it CallerProof keeps runs and contracts in the local ledger.

## What is stored

| Knowledge      | Where in Meko                                        | Why                                            |
| -------------- | ---------------------------------------------------- | ---------------------------------------------- |
| Contracts      | Artifacts, indexed by a conversation per library     | Verify without the consumer's code             |
| Proven facts   | Memories promoted to the datapack's shared knowledge | Any agent searching for the library finds them |
| Explanations   | Messages in a conversation per library               | A change is explained once, not on every run   |
| Decision trace | A turn per run, with plan and reasoning              | Shows how each verdict was reached             |

Each library uses a fixed handful of conversations, however many runs there have been. A contract
whose calls have not changed is not stored again, and a fact already published is not repeated.

Only changes confirmed by a reproduction script become facts.

The trace lists what differed, with the value before and after. A change accepted with
[`callerproof accept`](cli.md) appears in it with the reason given. In a run of an unmerged change the reason is marked as proposed, because
nobody has reviewed it yet.

Contracts over 900 KiB are stored compressed, to stay under the size Meko Cloud returns inline.

## Set up

1. Install and start Meko, following [its instructions](https://github.com/yugabyte/meko). A local
   server listens on `http://127.0.0.1:7777`.
2. Make the key available, without writing it into any file that is committed:

   ```sh
   export MEKO_API_KEY="$(meko token)"   # or the key your server issued
   ```

3. Turn it on in `callerproof.config.json`:

   ```json
   { "memory": { "provider": "meko", "url": "http://127.0.0.1:7777/mcp" } }
   ```

4. `callerproof doctor` should report `ok  memory`.

To share between people, point everyone at the same server and datapack. For Meko Cloud, set `url` to
`https://mcp.mekodata.ai/mcp` and `MEKO_API_KEY` to an API key from your account. The cloud plans meter stored
turns and searches; CallerProof stores one turn per run, and one for each new contract, fact and explanation.

For a server of your own on another machine, use `https` and name it in your environment as well. The key is not
sent to an address that only the configuration file names:

```sh
export MEKO_URL=https://meko.your-company.example/mcp
```

Both sides need this setting: a consumer's repository needs its own `callerproof.config.json` with
`memory.provider` set to `meko`, or `record` keeps the contract locally.

## The flow across two teams

```mermaid
sequenceDiagram
    participant C as Consumer repository
    participant M as Meko
    participant L as Library repository
    C->>M: callerproof record (calls that replay reliably)
    L->>M: callerproof verify (fetch contracts)
    L->>L: replay on both versions
    L->>M: proven facts and decision trace
    C->>M: an agent searches: "what changed in the library?"
```

The consumer runs, once per release or in their CI:

```sh
callerproof record --library your-library --revision "$(git rev-parse --short HEAD)"
```

The maintainer runs:

```sh
callerproof verify
```

No consumer source, install or test run is needed on the maintainer's side.

## Trust

Everything read from memory is treated as hostile input.

- A contract is checked against a strict schema, must hash to the value that referenced it, and can
  only name exports of the library it was filed under.
- Its calls are replayed on your machine; stored results never decide a verdict.
- Recalled text is shown, labelled as a note, and never acted on.

Calls whose data looks like a secret are dropped before they are recorded. Arguments are otherwise
stored as they were passed, so treat a datapack as being as sensitive as your consumers' test data.

Promoted facts are visible to everyone with access to the datapack and are not withdrawn
automatically.

## When memory is unavailable

| Command                    | Behaviour                                             |
| -------------------------- | ----------------------------------------------------- |
| `check`, `surface`         | Carry on and add a warning                            |
| `verify`, `record`         | Fail, because the result would be silently incomplete |
| `runs`, `report`, `accept` | Never connect                                         |
