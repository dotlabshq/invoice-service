# Security policy

Please report security issues privately through GitHub's
[Report a vulnerability](https://github.com/dotlabshq/invoice-service/security/advisories/new) on this
repository, or by email to **security@dotlabs.dev** (English or Turkish). Do not open a public issue.

- We acknowledge within 5 business days and send a first assessment within 15.
- We coordinate disclosure: by default 90 days, or when a fix is released if sooner.
- Good-faith research within this policy is welcome. Please do not degrade a running service, access
  other people's data beyond what is needed to show the issue, or use social engineering.
- Scope: this code, the `ghcr.io/dotlabshq/invoice-service` image and the `@baseworks/invoice` npm
  package. For someone else's deployment, report issues in the code, not in that deployment.
- There is no bug bounty; we credit reporters in the release notes if they wish.

## Supported versions

invoice-service and `@baseworks/invoice` are versioned together (see `CHANGELOG.md`): a service release that leaves the client
unchanged does not publish it, so the client's latest version can be lower than the service's.

| Version | Supported |
|---|---|
| 2.2.x, the latest release | yes: fixes ship as a new patch release |
| older than 2.2 | no: upgrade to the latest 2.2.x |

Releases since `@baseworks/invoice` moved to trusted publishing carry npm provenance; check it with
`npm audit signatures`.
