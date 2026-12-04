# opngw-action

GitHub Action that deploys an application to [opngw](https://opngw.com) **without a stored
secret**: the job asks GitHub for an OIDC ID token, opngw exchanges it for a deploy token of one
application (`opngw_gh_…`, one hour), and the action deploys, opens a preview per pull request and
removes it when the pull request closes. Guide:
[developers.opngw.com/developers/github-actions](https://developers.opngw.com/developers/github-actions).
Contract: [ADR-0113](https://github.com/benouarets-dev/opngw/blob/main/docs/adr/0113-reserved-domains-and-ci-deploys.md).

```yaml
name: deploy
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  id-token: write # the GitHub ID token for opngw
  pull-requests: write # the preview comment

jobs:
  deploy:
    runs-on: ubuntu-latest
    concurrency: deploy-${{ github.event.pull_request.number || github.ref }}
    steps:
      - uses: actions/checkout@v4
      - uses: benouarets-dev/opngw-action@v1
        with:
          application: 0193f5c2-7d1e-7c55-a3b1-1c2d3e4f5a6b
```

A push to `main` deploys `production`; an opened or updated pull request opens its preview and
posts its address as a comment; a closed one removes the preview.

## Setup

1. In the console, open the application › **Settings** › **Deploy from GitHub Actions** and add
   trust rules, e.g. `repo:acme/shop:ref:refs/heads/main` (pushes to `main`, optionally limited
   to environments) and `repo:acme/shop:pull_request` (previews). The page shows the application
   id for the `application` input.
2. Previews need one environment with `pull_requests: true` in `opngw.yaml`.
3. Add the workflow. Forks get no ID token from GitHub, so their pull requests cannot open
   previews this way.

## Inputs

| Input          | Default                 | Meaning                                                                                                                                                                                                              |
| -------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`       | `https://app.opngw.com` | Console origin of the installation; the ID token's audience.                                                                                                                                                         |
| `application`  | (required)              | Application id (UUID). With `token` also `<tenant>/<name>` or `<organization>/<tenant>/<name>`.                                                                                                                      |
| `manifest`     | `opngw.yaml`            | Pushed before a deploy when the application has no connected repository and the file differs from the stored manifest. Empty: never.                                                                                 |
| `environment`  | `production`            | Environment deployed by `deploy`.                                                                                                                                                                                    |
| `mode`         | `auto`                  | `auto`: `pull_request` opened, synchronize, reopened, ready_for_review → `preview`; closed → `cleanup`; other `pull_request` activity does nothing; every other event → `deploy`. Or `deploy`, `preview`, `cleanup`. |
| `images`       |                         | `component=registry/name@sha256:…` per line (or comma separated): ready images, e.g. built earlier in the job. Components without one are built by opngw from the connected repository.                              |
| `token`        |                         | Fallback without OIDC: a management token (`opngw_pat_…`) or CLI login token (`opngw_rt_…`) with `config:deploy`, from a secret.                                                                                     |
| `wait`         | `true`                  | Follow the deployment until it succeeded, failed or was superseded; build output is streamed into the log.                                                                                                           |
| `timeout`      | `30`                    | Minutes to wait.                                                                                                                                                                                                     |
| `comment`      | `true`                  | Post or update one comment per application on the pull request with the preview address.                                                                                                                             |
| `github-token` | `${{ github.token }}`   | Token for that comment (`pull-requests: write`).                                                                                                                                                                     |

## Outputs

| Output          | Meaning                                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| `deployment-id` | Id of the deployment (production or preview).                                       |
| `status`        | `succeeded`, `failed`, `superseded`, or the status at the start with `wait: false`. |
| `environment`   | The deployed environment (`<base>-pr-<n>` for previews).                            |
| `url`           | First address of the deployed environment.                                          |
| `preview-url`   | First address of the preview (previews only).                                       |

The step fails when the deployment fails (with the end of the failed builds' output), not when it
was superseded by a newer one (a warning) or the manifest takes no previews (a warning, nothing
deployed).

## Errors

Every API error is printed with its code and what to do:

| Code                                                                                                 | Meaning                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid_token` (401)                                                                                | The ID token was rejected: the `server` input is not exactly the console origin (audience), the token is too old, or the run is `pull_request_target`. The run's claims are printed. |
| `token_replayed` (401)                                                                               | The ID token was exchanged before; re-run the job.                                                                                                                                   |
| `untrusted` (403)                                                                                    | No trust rule matches the run's `sub` (printed), the application id is wrong, or the rule is pinned to another repository id.                                                        |
| `github_unavailable` (503)                                                                           | opngw could not load GitHub's keys; retried twice, then retry the job.                                                                                                               |
| `github_scope` (403)                                                                                 | The deploy token may not do this: an environment outside the rule, a preview with a push token, a deploy with a pull request token.                                                  |
| `unauthorized` (401)                                                                                 | Token unknown or expired (or its rule was deleted).                                                                                                                                  |
| `no_previews` (422)                                                                                  | No environment takes pull requests: warning, nothing deployed.                                                                                                                       |
| `bad_request` (400), `forbidden`, `not_found`, `invalid_manifest`, `reserved_domain`, `branch_quota` | As the message says.                                                                                                                                                                 |

A job without `permissions: id-token: write` gets no ID token; the action says so.

## Examples

- [`examples/deploy.yml`](examples/deploy.yml): opngw builds from the connected repository.
- [`examples/images.yml`](examples/images.yml): build the image in the workflow, push it to GHCR,
  deploy it by digest.
- [`examples/monorepo.yml`](examples/monorepo.yml): one application per folder, deployed when its
  folder changed.
- [`examples/token.yml`](examples/token.yml): a management token instead of OIDC.

## Development

Node 24, pnpm. `src/` is TypeScript; `dist/index.js` is the ncc bundle GitHub runs and is
committed.

```sh
pnpm install
scripts/check.sh   # format, lint, typecheck, tests, bundle, dist/ up to date
```

Release: commit `dist/`, tag `v1.x.y` and move the `v1` tag to it.

## License

[MIT](LICENSE)
