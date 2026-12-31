# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

First release.

### Added

- `check`: run consumers' tests on the current release and on a change, record how they call the
  library, replay those calls on both versions, and report differences with verified reproduction
  scripts.
- `verify` and `record`: share recorded usage, so a change can be verified without consumer code.
- Docker and bubblewrap sandboxes.
- File and PostgreSQL ledgers.
- Shared memory through Meko.
- Optional explanations from Gemini, Claude or an OpenAI-compatible endpoint.
- MCP server, GitHub Action and read-only dashboard.

Known gaps are listed in [Limitations](docs/limitations.md).
