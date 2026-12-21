# Releasing

Releases version the self-hosted container images. They do not gate the
Cloudflare production deploy.

## Versions and image tags

Releases use calendar versions `vYYYY.M.N`, in UTC. `N` starts at `0` each
month and counts extra releases that month: `v2026.12.0`, `v2026.12.1`,
`v2027.1.0`. Both images share the version.

| Tag            | `schematic` and `alert-feed-daemon` image                       |
| -------------- | --------------------------------------------------------------- |
| `vYYYY.M.N`    | That release. Never moves. Pin this for reproducible upgrades.  |
| `latest`       | The newest release. Moves only when a release publishes.        |
| `edge`         | The newest build of `main`. Passes CI but is not a release.     |
| `sha-<commit>` | A specific `main` build, for bisecting or pinning a fix early.  |

`compose.yaml` reads `SCHEMATIC_VERSION` (default `latest`) for both images.

`edge` and `sha-` tags come from pushes to `main`: the
[Schematic workflow](../.github/workflows/schematic-docker.yml) builds on any
non-documentation change and the
[daemon workflow](../.github/workflows/alert-daemon.yml) on daemon, protocol or
Cargo changes.

## How a release happens

The [Release workflow](../.github/workflows/release.yml) runs on every push to
`main`, on the first of each month, and on manual dispatch. It:

1. Computes the next version from the current month and the existing tags.
2. Runs [git-cliff](https://git-cliff.org/) with [cliff.toml](../cliff.toml)
   over the conventional commits since the last tag and prepends the section to
   `CHANGELOG.md`.
3. Force-pushes that single commit to `release/next` and opens or updates the
   `chore(release): vYYYY.M.N` pull request. With no releasable commits, it
   closes the PR instead.

Merging the PR puts an untagged version at the top of `CHANGELOG.md`. The
workflow run for that push detects it and:

1. Runs both CI suites and builds both multi-architecture images, pushing
   `vYYYY.M.N` and `latest`.
2. Creates the tag and GitHub Release from the merged changelog section, after
   both images publish.
3. Regenerates the release PR for the next version.

The notes group commits as breaking changes, new agencies (`feat(agencies): add
…`), features, fixes, performance and reverts. They omit `chore`, `docs`,
`test`, `ci`, `refactor` and similar commits, which covers nightly
`chore(schedules)` data refreshes, station data refreshes and dependency
updates. Write the commit subject as the release note you want.

### Why the images build in the release run

Tags and releases created with `GITHUB_TOKEN` do not trigger other workflows.
Building both images in the release run through `workflow_call` avoids a
personal access token or GitHub App. The same limitation means CI does not run
on the release PR itself. It changes only `CHANGELOG.md`, and the release run
repeats both CI suites before publishing.

### One-time repository setting

`GITHUB_TOKEN` can open pull requests only when **Settings → Actions → General →
Workflow permissions → Allow GitHub Actions to create and approve pull
requests** is enabled. Without it the PR step fails; nothing else needs a
secret.

## Cut a release

1. Open the `chore(release): vYYYY.M.N` PR. Check the version is for the
   current month. If a month has turned since the last push to `main`, run the
   Release workflow manually to regenerate it.
2. Review the notes. Edit `CHANGELOG.md` in the PR only right before merging,
   because the next push to `main` regenerates the branch.
3. Merge it. Monthly releases merge the PR the scheduled run refreshes; ad hoc
   releases merge the same PR at any time.
4. Sync Forgejo and redeploy, as after any merge to `main`:
   `git pull --ff-only`, `git push forgejo:jon/schematic.git main`, then
   `bun run deploy`. The nightly refresh publishes only when GitHub and Forgejo
   `main` match and the live deployment records the parent commit, so skipping
   this stops nightly data publishes until someone does it.

Only the release PR may edit `CHANGELOG.md`. The workflow treats an untagged
top section as a merged release.

## Verify a release

- The Release run on the merge commit is green, including both image jobs.
- The GitHub Release lists the notes and both image tags.
- `docker buildx imagetools inspect ghcr.io/joncrangle/schematic:vYYYY.M.N`
  and the same for `alert-feed-daemon` show `linux/amd64` and `linux/arm64`,
  and `latest` resolves to the same digest.
- A fresh `SCHEMATIC_VERSION=vYYYY.M.N docker compose up -d` starts both
  services.

If the image or publish job fails, re-run the failed jobs of that run. Do not
merge another release PR first: a later push to `main` would publish the
pending version from a newer commit.

## Roll back

Run the **Point latest at a release** workflow with the previous version, such
as `v2026.12.0`. It retags both images' `latest` to that release without a
rebuild. Self-hosters pinned to a version are unaffected. Ship the fix as a new
release; never move or delete a published version tag.

## Cloudflare deploy and nightly data

Production on Cloudflare deploys continuously from `main` with
`bun run deploy`, independent of releases. A release marks a point that
self-hosters can pin, not what production runs.

The nightly Forgejo topology refresh commits `chore(schedules): refresh
generated schedule assets` to `main` and deploys them. Those commits rebuild
`edge`, leave the release PR unchanged, and reach `latest` with the next
release.
