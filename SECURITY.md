# Security policy

## Reporting a vulnerability

Please report privately, not in a public issue: use
[**Report a vulnerability**](https://github.com/rishabh0049/CallerProof/security/advisories/new) on the Security
tab of this repository.

Include what an attacker controls, what they gain, and the smallest steps that show it. You will get a
reply as soon as a maintainer can look, and credit in the advisory if you want it.

## Supported versions

Fixes go into the latest release.

## Scope

The [threat model](docs/security/threat-model.md) says what CallerProof defends against and what it does
not. Especially interesting:

- escaping a sandbox, or making the host read or write outside a workspace;
- reaching the network or host environment from tests or replays;
- making a run report success when it could not verify something;
- injection into generated scripts, pull request comments, terminals or the dashboard;
- getting past the dashboard's access checks.
