# MCP server

`callerproof mcp` serves CallerProof over the [Model Context Protocol](https://modelcontextprotocol.io) on standard
input and output, so a coding agent can check its own change.

```json
{
  "mcpServers": {
    "callerproof": {
      "command": "callerproof",
      "args": ["mcp", "--config", "/absolute/path/to/callerproof.config.json"]
    }
  }
}
```

The server inherits its environment from the client, so give it `MEKO_API_KEY` there if you use shared
memory.

`verify_change` compares your working copy with `library.baseline`, by default the latest release on npm. For a
library that is not published there, set it to `path:<copy of the old version>`.

## Tools

| Tool             | Arguments           | What it returns                                                         |
| ---------------- | ------------------- | ----------------------------------------------------------------------- |
| `who_depends_on` | `export` (optional) | Which consumers call that export, with real example calls               |
| `verify_change`  | none                | Replays recorded usage against the working copy and reports differences |
| `get_report`     | `runId` (optional)  | A stored report, the latest by default                                  |

A useful instruction for an agent working on a library:

> Before changing the behaviour of an exported function, call `who_depends_on` for it. After editing,
> call `verify_change` and explain any difference it reports.

## Safety

- The tools take no paths or commands. The library, contracts and sandbox all come from your
  configuration.
- `verify_change` runs the working copy in the sandbox.
- Replies quote consumer code, test names and error messages. Each one is marked as data rather than
  instructions, stripped of control characters and size limited. An agent should still be treated as
  able to read hostile text here.
- If shared memory is configured but unreachable, `who_depends_on` says its answer is incomplete and
  `verify_change` fails.
