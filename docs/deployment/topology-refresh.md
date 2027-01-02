# Run automatic topology refresh on your own deployment

Forgejo and a NAS are not requirements. Self-hosted Bun or Node applications refresh local SQLite through the application's scheduler. Cloudflare deployments can refresh remote D1 from any host that runs Bun, including cron, systemd, a scheduled container, Forgejo Actions, or an opt-in GitHub Actions workflow.

| Application hosting     | Refresh runs on                    | What you configure                                                            |
| ----------------------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| Self-hosted Bun or Node | The long-lived application process | Initial SQLite seed, persistent `DATA_DIR`, and `initSchedulers()` at startup |
| Cloudflare Workers Free | An external Bun host               | Existing D1 database, private Wrangler JSON, API credentials, and a daily job |
| Cloudflare paid         | The same external Bun host         | The same portable job; this code does not add a Worker GTFS cron              |

## Start self-hosted refresh without another job

From your deployment checkout, replace `AGENCY_ID` with one registered seed agency and use the same persistent directory for seeding and serving:

```sh
bun install --frozen-lockfile
export DATA_DIR=/var/lib/schematic
bun scripts/seed.ts --agency=AGENCY_ID --db=sqlite
bun run build
bun run start
```

Repeat the targeted seed for each agency you intend to populate. Give the application user write access to `DATA_DIR`. In a container, mount that directory as a persistent volume. The runtime maps `DB_TRANSIT` to `DATA_DIR/transit.db`, alongside `DATA_DIR/push-notifications.db` for notifications. The seed script defaults to `./data` when `DATA_DIR` is absent, but the self-hosted runtime requires `DATA_DIR`; set it explicitly.

Container images contain application code and committed lookup assets, with no pre-seeded GTFS
databases. Initialize your selected agencies once in the persistent volume before starting the app:

```sh
docker compose run --rm schematic init --agency=ttc,go
docker compose up -d schematic
```

Choose your agency IDs, `--agency=all`, or a region such as `--scope=ca/on`. The initializer
downloads feeds and reconciles SQLite without changing source manifests or generated assets.
It returns a nonzero status when any selected agency is skipped; successful agencies remain
initialized. Existing volumes work across image upgrades. Repeat initialization when adding an
agency or repairing its topology, rather than on every restart.

`bun run start` calls the compiled server's `initSchedulers()` before serving requests. A custom Node launcher must use Node 22.13+ with `node:sqlite` available and call `initSchedulers()` once before serving requests. The repository's start command is Bun-specific, not a Node HTTP launcher. The optional Forgejo workflow's Node 24 container is not an application requirement.

The topology timer is independent of alert scheduling. It arms the next 04:00 UTC opportunity and allows one cycle in flight. Keep the application running. Importing the server alone starts no timers, startup does not refresh every agency, and restarts do not catch up missed runs. No separate CI or cron job is needed for this local SQLite path. The remote CLI below targets Cloudflare D1, not local SQLite.

## Prepare an external runner for remote D1

Workers Free has a 10 ms CPU budget, insufficient for full GTFS projection. The Worker cron remains alerts-only. Run topology refresh outside the Worker, even if you use a paid plan and want to keep this portable setup.

Use a trusted checkout with the current agency registry and Bun 1.4.2 as in the supplied workflow. The host also needs `curl` with HTTP/2 on `PATH` for feeds that declare the [browser page-load profile](../agency-reference/topology.md#static-topology-options); the supplied workflow's `node:24-bookworm` image and the application's Docker image include it. Install locked dependencies before supplying credentials to the refresh process:

```sh
bun install --frozen-lockfile
bun scripts/refresh-topology.ts --config=/etc/schematic/topology-wrangler.json
```

The noninteractive CLI refreshes existing remote `DB_TRANSIT` topology directly. It does not use a SQLite source, populate an empty agency partition, generate repository artifacts, or deploy the Worker. It is for deployments that do not run the [asset job](#generated-schedule-assets). That job applies each new feed to D1 together with its station data, so running this CLI against the same database would move D1 ahead of them. Give the runner memory headroom for compressed archives, projection indexes, and destination comparisons. Streaming CSV avoids a whole-file `stop_times.txt` string, but it does not impose a fixed ceiling on total process memory.

Supply `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` through your scheduler's secret store or a private environment file. Scope the token to the intended account's D1 read/write access; this CLI needs no deployment permissions. The supplied workflow's [asset job](#generated-schedule-assets) does. Set `WRANGLER_SEND_METRICS=false` and `CI=true` for unattended runs. Do not put credentials in command arguments, commit them, enable shell tracing, or print the config.

The config must be plain JSON, not JSONC. This template deliberately fails validation until you substitute your existing D1 database's name and real UUID:

```json
{
  "d1_databases": [
    {
      "binding": "DB_TRANSIT",
      "database_name": "YOUR_EXISTING_DATABASE_NAME",
      "database_id": "YOUR_EXISTING_DATABASE_UUID"
    }
  ]
}
```

Store the config outside the checkout with directory mode `700` and file mode `600`, owned by the job user. It needs exactly one `DB_TRANSIT` entry, a database name containing only letters, digits, `_`, or `-`, and a non-placeholder UUID. No Worker entrypoint, notification binding, or deployment configuration is required. The runner must reach the operator feeds and Cloudflare's API.

Initial population is manual for this CLI. The [asset job](#generated-schedule-assets) seeds an agency D1 has never stored by itself. In your deployment checkout, first configure its normal Wrangler `DB_TRANSIT` binding to your actual database, then run a targeted seed:

```sh
bun scripts/seed.ts --agency=AGENCY_ID --db=remote
```

Unlike the refresh CLI, `seed.ts` uses normal Wrangler config discovery, not `--config`. It builds a local SQLite projection and can regenerate repository artifacts. Run it in your operator checkout and review those changes. Do not run an all-agency backfill as part of the daily refresh.

### Migrate an existing remote database

`route_stops` and `stop_routes` are stored `WITHOUT ROWID`, which saves one billed write per row. A new database is created that way. One created earlier keeps working and keeps its old cost until you migrate it once:

```sh
bun scripts/migrate-topology-tables.ts --config=/private/path/topology.json          # plan only
bun scripts/migrate-topology-tables.ts --config=/private/path/topology.json --apply
```

- **Deploy first.** Deploy the version that has this script before you migrate. An older Worker rebuilds the `idx_stops_agency_code` index that the migration drops, one billed write per stop.
- **Time it away from the daily refresh.** A refresh that lands midway is safe: the swap is refused, nothing changes, and the next run copies that agency again. The migration's writes also count toward that UTC day's `--d1-daily-cap`, so the refresh may hold feeds back until the next day.
- **Reading continues.** Copies are built beside the live tables. One final import checks that they match exactly, swaps both tables and builds one index. D1 answers no other query while an import runs.
- **Stopping is safe.** Run the same command again; it keeps every agency already copied. `--max-writes` (2,000,000 by default) limits one run, but must cover the swap's index build, one write per `route_stops` row.
- **Going back.** `--to=rowid --apply` rebuilds the old shape the same way, at about 1.7 times the writes. Reverting the code does not need it, because older versions read either shape.

## Schedule the CLI with cron, systemd, or a container host

Run daily at 04:00 UTC and serialize executions. Choose one scheduler for each destination. Multiple independent hosts do not share a lock.

For a Linux cron implementation that supports `CRON_TZ`, this example assumes `/usr/local/bin/schematic-topology-refresh` is your private wrapper. The wrapper changes to the trusted checkout, loads credentials without tracing or printing them, and runs the CLI command above. Replace all paths with your host's paths.

```cron
CRON_TZ=UTC
0 4 * * * /usr/bin/flock -n /var/lib/schematic/topology-refresh.lock /usr/local/bin/schematic-topology-refresh
```

If your cron does not support `CRON_TZ`, configure the scheduler's timezone explicitly or use systemd's UTC calendar instead. Ensure Bun is on the job's `PATH`; interactive shell settings do not necessarily apply to cron.

For systemd, create these units on your own host. `/etc/schematic/topology-refresh.env` must be a mode-`600` file containing the credential environment variables and the non-secret `WRANGLER_SEND_METRICS=false` and `CI=true` settings. Adjust Bun's installation path in both `ExecStart` and `PATH`; the CLI also launches `bunx`.

```ini
# schematic-topology-refresh.service
[Service]
Type=oneshot
User=schematic
WorkingDirectory=/opt/schematic
EnvironmentFile=/etc/schematic/topology-refresh.env
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/bun scripts/refresh-topology.ts --config=/etc/schematic/topology-wrangler.json
UMask=0077
```

```ini
# schematic-topology-refresh.timer
[Timer]
OnCalendar=*-*-* 04:00:00 UTC
Unit=schematic-topology-refresh.service

[Install]
WantedBy=timers.target
```

Install and enable the timer using your host's service administration tools. These units intentionally omit catch-up execution. systemd does not start another instance of the same service while it is active.

A scheduled container can run the same CLI from a trusted checkout or image with Bun and locked dependencies. Inject credentials at runtime, mount the private config read-only, set the daily UTC schedule, and disable overlapping jobs in the container scheduler. No NAS-specific image, host label, or container platform is required.

## Enable the supplied Forgejo workflow only if you use Forgejo

The repository includes `.forgejo/workflows/topology-refresh.yml`. It runs daily with `0 4 * * *` and supports manual dispatch, with one concurrency group and no push or pull-request trigger. Its `assets` job [commits and deploys generated schedule assets and station data, then updates D1](#generated-schedule-assets). It does not run `scripts/refresh-topology.ts`; for D1 refresh alone, schedule that CLI instead.

In your own Forgejo repository:

1. Register a runner whose label supports the workflow's `node:24-bookworm` job container and Node 24-based actions. Set repository variable `TOPOLOGY_RUNNER_LABEL` to that exact label. For example, `ubuntu-latest` works only if your runner registers that label with a suitable container-capable mapping.
2. Enable repository Actions. If you use a mirror, ensure the workflow and current registry reach its default branch and that Actions is enabled for that repository. Synchronize it through your own operator workflow; application code does not configure or push Git remotes. Merely editing a local file does not schedule it.
3. Set repository secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `TOPOLOGY_WRANGLER_CONFIG`. The last secret is the substituted JSON above.
4. Ensure the runner provides `RUNNER_TEMP` and can fetch the pinned checkout and setup-bun actions. Test with manual dispatch, then inspect the per-agency results.

Repository variables and secrets live under **Settings → Actions → Variables**
and **Settings → Actions → Secrets**. They belong to the Forgejo repository,
so recreating a repository requires configuring them again. A Git push copies
workflow files, not these settings.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `TOPOLOGY_RUNNER_LABEL` | An online container-capable runner's label, such as `ubuntu-latest` |
| Secret | `CLOUDFLARE_API_TOKEN` | An API token with D1 edit access to the target Cloudflare account. The asset job also needs Account Analytics read, to read the day's D1 writes and the account's monthly usage; Workers Scripts edit; and Zone Workers Routes edit for configured routes |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | The account ID that owns the transit database |
| Secret | `TOPOLOGY_WRANGLER_CONFIG` | The plain JSON configuration above, with the existing transit database's name and UUID substituted. The asset job also uses it for station data |
| Secret | `DEPLOY_WRANGLER_CONFIG` | Asset job: your whole private `wrangler.jsonc`, as used by `bun run deploy`. Update it whenever that file changes |
| Secret | `GH_DEPLOY_KEY` | Asset job: the private half of an ed25519 SSH deploy key with write access to the GitHub repository |
| Secret | `GH_ISSUES_TOKEN` | Report job of every scheduled workflow: a fine-grained GitHub token for this repository alone, with Issues read and write. When a job fails it opens one public GitHub issue naming the job and run, updates it while the job keeps failing, and closes it on the next success. A second issue lists the agencies whose own data needs a person. If the token expires, only the report job fails |
| Secret | `FEED_FLIXBUS_API_KEY` | Asset job: the key in [`.env.example`](../../.env.example), to rebuild both FlixBus schedules. Without it they are reported as failed feeds and keep their stored data |
| Secret | `FEED_AC_TRANSIT_API_KEY` | Asset job: the key in [`.env.example`](../../.env.example), sent as a header to download AC Transit's timetable. Without it AC Transit is reported as a failed feed and keeps its stored data |
| Secret | `FEED_WMATA_API_KEY` | Asset job: a WMATA developer key, sent as a header to download its timetables. Without it WMATA is reported as a failed feed and keeps its stored data; other agencies are unaffected |
| Secret | `FEED_RMWB_API_KEY`, `FEED_RIDE_CK_API_TOKEN`, `FEED_MID_PEN_API_TOKEN` | Asset job: the keys in [`.env.example`](../../.env.example) for Wood Buffalo, Ride CK and Mid-Pen timetables. Without one, that agency is reported as a failed feed and keeps its stored data |
| Secret | `FEED_NJT_API_USERNAME`, `FEED_NJT_API_PASSWORD` | Asset, station data and live timetable jobs: the NJ TRANSIT developer login in [`.env.example`](../../.env.example). The jobs share the deployed app's stored token rather than logging in again, so `CLOUDFLARE_API_TOKEN` needs D1 edit. Without them NJ TRANSIT is reported as a failed feed and keeps its stored data |
| Secret | `FEED_EMBARK_API_KEY` | Asset job: the key EMBARK issues, sent as a query parameter to download its timetable. Without it EMBARK is reported as a failed feed and keeps its stored data |
| Secret | `FEED_511_API_KEY` | Asset job: the key 511 SF Bay issues, sent as a query parameter to download LAVTA Wheels' timetable. Without it LAVTA is reported as a failed feed and keeps its stored data |
| Secret | `FEED_ONEBUSAWAY_API_KEY` | Live timetable and station data jobs: the key in [`.env.example`](../../.env.example) for ST Express live trips. Without it those trips aren't compared |
| Secret | `PUSH_TOKEN_FORGEJO` | Optional: a `write:repository` token, only if the automatic job token cannot push to Forgejo `main` |

The workflow strips whitespace and surrounding quotes from both Cloudflare secrets, then requires the account ID to be 32 lowercase hex characters.

With `fj` authenticated to your Forgejo host, you can set the non-secret runner
label using:

```sh
fj --host forgejo.example.com actions variables --repo OWNER/REPO create TOPOLOGY_RUNNER_LABEL ubuntu-latest
```

Replace the host, repository, and runner label with your own. The `fj` token
needs `write:repository` to change Actions variables or secrets; read access
can list settings but cannot configure them. Enter secret values in Forgejo's
settings so they do not appear in shell history or command arguments.

GitHub Actions is this repository's CI; Forgejo runs only the nightly refresh.
`RUNNER_TEMP` comes from the runner, and the workflow already sets `CI` and
`WRANGLER_SEND_METRICS`. Do not copy a deployment's `.env` into Actions.

On a slow CPU without AVX (an Intel Celeron N5095, for example),
`wrangler check startup` exceeds its fixed timeout, so the `assets` job sets
`SKIP_WORKER_STARTUP_CHECK`. GitHub CI runs that check on pull requests, and
Cloudflare rejects an upload that starts too slowly.

The workflow installs Bun 1.4.2 and uses `bun install --frozen-lockfile`. Each step that reads or writes D1 writes its credentials to a private temporary config and removes it on exit.

Fetching `oven-sh/setup-bun` from GitHub downloads an action for the Forgejo runner to execute. It does not execute GitHub Actions or consume GitHub-hosted CI minutes.

Use read-only inspection of repository Actions settings, registered runners, and task history to check configuration. A runner label or empty task history does not prove that a runner is online or can execute this job. Verify with manual dispatch before relying on the schedule.

### Generated schedule assets

Static schedule packs, alert identities and station data ship inside the
Worker, and must move to a new feed together with that agency's D1 rows. The
`assets` job keeps them together:

1. `scripts/refresh-schedule-assets.ts` downloads current feeds and regenerates
   those assets through the seeder's publishers. It reports changed agencies and
   calendars that end within two weeks. An agency is held back, keeping its
   committed assets, when its feed cannot be downloaded or read or its new assets
   fail the size budget or integrity checks `deploy:check` runs. The log lists
   each one with the reason and calendar end date, and the other agencies still
   go through the steps below. A failed or invalid publisher feed only warns,
   until that agency's committed schedule calendar ended more than a week ago.
   After that, and for any other hold-back, the agency is listed in the public
   GitHub issue "Agencies whose data needs attention", which each run updates and
   which closes when it is empty. The job itself fails, after publishing, only when
   the fault looks like ours: no feed could be read, D1, its write budget or the
   deadline held an agency back, or the run refused the feeds of 20 agencies.
   The same step reads D1, never writes it, for every agency with a static
   feed. When D1 or `src/generated/station-data.json` records an older feed
   hash and the new feed's first service day has begun in the agency's time
   zone (a service day ends at 03:00 local time), it plans that agency's D1
   write, then regenerates its `stationIndex` and the interchange endpoints the
   feed changes, using D1's stations for the other agencies. Most feeds are
   published already in effect and apply the same night. A registered agency D1
   has never stored is seeded by the same step (`--seed-missing`). A region with a peer
   agency D1 has not stored yet keeps its committed interchanges. A feed that
   has not taken effect is listed as waiting and recorded in
   `src/generated/station-data.json`, and the agency's committed assets stay as
   they are. If D1 is not on the feed `main` records while the next feed is
   still waiting, the agency is held back as an error, because only a manual
   seed can repair it. Without D1 access the script skips these agencies rather
   than publish their alert identities ungated.

   The step also rebuilds the indexes some agencies keep in `manifest.json`
   (station boards, timetable and train-map vendors, ferry legs, Passio and
   Samsara stations) with the module `scripts/seed.ts` uses, so the manifest,
   `schematic.json`, alert identities and interchanges move in one commit. An
   index joined to a vendor roster outside the feed is compared every night,
   and a roster change alone is committed without a D1 write. If that roster
   cannot be read or parsed, the agency keeps its committed data and is
   reported on the same terms as an unreadable feed.

   An agency is held back when a new feed or roster would remove more than a
   third of a manifest index or of the stations that have platforms. Ordinary
   seasonal changes are smaller. Publishers sometimes export part of a network
   for a night, or one that matches no station, so the first two nights only warn. From the third night the
   agency is listed: reseed it if service really shrank, or map its stations
   again if the operator renumbered its stops. A good night starts the count again.

   A smaller station list is accepted without a person once the operator's live trips
   bear it out. Every run compares them, by trip ID, with the stored timetable and the
   smaller feed, and logs the result with a fixed reason word. When in doubt the feed stays
   held back and the agency stays listed.

   - Any run can disagree, which starts the count again. A disagreement is lost if that run's
     push fails. Live trips disagree when one, even cancelled or deleted, is a trip or route
     only the stored timetable has; when a trip or vehicle calls at a station the cut would
     drop; when an unknown trip doesn't name a route the smaller feed has; or when over a
     tenth of trips are unknown.
   - Only the 18:00 and 22:00 UTC runs count a day as agreeing, once a day. At least five
     tracked trips must run, on at least half the routes the smaller feed schedules that day,
     and one must be of each lost route's mode.
   - A day proves nothing when any of the agency's live feeds can't be read whole, or states
     a time over 15 minutes off either way; when its trips or stops are matched other than by
     ID; or when it also relies on a live source other than GTFS-Realtime that could show
     more vehicles.
   - Every lost route must have been due on an agreeing day. Dates the stored calendar covers
     are read from it. Once all of it has ended, the weekdays the route ran in its last 28
     days stand in, so holidays after that can't be known. A route that missed one of those
     weekdays in the last week, or had no service in 28 days, leaves the cut to a person.
   - Every station the cut would drop must have been served by a lost route. A cut that drops
     stations from a route it keeps leaves that to a person.
   - The 22:00 UTC run applies the feed after five agreeing days in the last 21, three of them
     weekdays in the agency's time zone, at least seven days after the count began. The day
     it began isn't counted. The count also starts again when the feed serves other stations
     or routes, or another number of trips on a route, or when a whole feed returns. A feed
     that waits for its first day or for D1 writes leaves the count as it is.

   D1 holds no trip times, so a lost route that runs only when no run looks, such as one early
   peak trip, can be missed. The runs look at 04:00, 07:00 to 11:00, 18:00 and 22:00 UTC.

   `src/generated/station-data.json` holds the count in `cut`. A feed that serves none of our
   stations, or a manifest index that shrank, is never accepted this way. ECAT's file serves
   none of our stations, so it is never compared and always stays with a person. An accepted
   agency gets `cutAccepted` there and stays in the issue, because its map may still
   draw service that ended. Stations that return later come back by themselves, and so do
   interchanges within the agency's own region. An interchange with an agency in another
   region doesn't: once the cut removes it, it needs an interchange reseed.

   A stop the operator only renamed keeps its station. When a stop has the ID it
   had, within 50 metres, under a name that isn't another station's, the step adds
   `"stop:<stop_id>:<new name>"` to `stationAliases` in `schematic.json` and commits that with the new feed.

   Both FlixBus feeds are built from about 900 station-board requests. They are
   read every four days, because each read covers the next seven; the nights
   between are listed as not due. A failed read is retried the next night. When
   a read finds the same network, nothing is committed. Name the agency with
   `--agency` to read it regardless.

   Workers Free allows an account 100,000 D1 row writes a UTC day across every
   database, and Workers Paid includes 50 million a month.
   Each run reads the writes every database has made since 00:00 UTC from the
   Cloudflare GraphQL analytics API, and logs one line: `D1 usage read: ok,
   N rows written (today UTC), budget M`. It admits writes, counted per row
   and index entry, only while the day stays under `--d1-daily-cap` (80,000 by
   default, which suits Free; the workflows pass 1,000,000 for Paid) less a 10,000
   reserve for notifications and other traffic. Manual seeds, manual
   dispatches and notification writes all count against the same day, so a
   large manual seed leaves less for the runs after it. Each admission also
   keeps the estimated writes of other agencies' pending feeds in effect by
   that UTC date, so no run spends what a due feed needs. If the usage cannot
   be read (no Account Analytics read on the token, an HTTP or GraphQL error,
   or an account-wide zero, which notifications alone rule out), the line reads
   `D1 usage read: FAILED` and the run admits at most 10,000. One run admits
   at most `--d1-budget` (40,000 by default; the workflows pass 400,000, which
   fits a full rewrite of the largest agency); a
   single write above that is held back as an error, to run
   by hand with `bun scripts/seed.ts --agency=AGENCY_ID --db=remote` once the
   feed has taken effect.

   A feed in effect that does not fit is listed as deferred, keeps its
   committed assets, and is recorded as waiting in
   `src/generated/station-data.json`. Pending feeds that have taken effect are
   prepared first, then waiting ones, then the rest, and the morning runs
   select the first two. A feed deferred by a second run, deferred on a later
   day than it began waiting, or whose committed calendar ends within three
   days, is held back as an error. The record carries across new feed hashes,
   so a publisher that re-zips its feed daily still escalates. An agency's
   first regeneration of a feed D1 already holds is limited to 25 agencies per
   run. The same limit covers agencies whose feed D1 took before it stored
   `route_service_days`: each gets its row through D1 alone, three billed
   writes, with no commit or deploy.

   A feed that cannot be read for 21 days in a row is held back
   as an error even when its calendar has not ended, or has no service dates.
   Each workflow passes `--deadline-minutes` below its timeout: 75 of the
   nightly job's 120 minutes and 35 of the morning job's 60. After it, the step
   starts no further agency. Those it did not reach are recorded as waiting,
   so the next run, a morning one included, takes them first. They are listed
   as a warning, or as an error when one had a due feed or a calendar ending
   within three days.

   The run reads the D1 schema and every agency's applied hashes once. A manual
   seed can outdate those hashes mid-run, so an agency is skipped, deferred, refused
   or recorded as pending only after its own are read again, and the queued writes are sized again at the end within
   the same budget. The log closes with the time spent on downloads, projection,
   D1 reads and publishing, in total and for the ten slowest agencies. Download
   time includes waiting while another agency is processed, so it can exceed the
   run's length and doesn't count towards the slowest.
2. `scripts/publish-schedule-refresh.ts` stops if nothing changed. It refuses
   changes outside the generated asset directories, those agencies'
   `schematic.json`, `manifest.json` for agencies with manifest indexes, and regional `interchanges.jsonc` files, and a
   `DEPLOY_WRANGLER_CONFIG` that lacks a binding, rate limit, cron, or
   compatibility flag declared in `wrangler.sample.jsonc`. It then runs
   `deploy:check`, the tests, the build, and the Worker checks without
   credentials. The supplied workflow skips the startup profile.
3. It commits and pushes to `main` on GitHub, then Forgejo, without forcing.
   Both must still be at the checked-out commit.
4. It runs `bun run deploy` only when the live deployment records that commit's
   parent. Changing a Worker secret deploys a version that records no commit, so
   the step looks past those to the last deploy, and goes on only if both
   versions have the same script. Otherwise `main` holds code nobody deployed, and the step fails
   after pushing. When nothing changed and production does not run `HEAD`, it
   fails if a commit production lacks is one of this job's asset commits, or
   if it cannot tell, and otherwise warns, so idle runs after an ordinary
   merge stay green until someone deploys.
5. After a successful publish, `scripts/apply-station-data.ts` writes the
   regenerated agencies' rows to D1 once their files match `HEAD` and the
   publish step has confirmed production runs `HEAD`, so D1 never leads the
   Worker bundle, and fails while production does not run `HEAD`. It reads the
   schema, feed hashes and changed tables for many agencies at once, and up to
   50 agencies share an import of at most 5,000 estimated writes. A larger
   agency gets its own import. A shared import that fails twice is replaced by
   one write per agency. Each of those retries a failed Wrangler command twice
   and reads D1 afresh, so repeating a half-applied import is safe. An agency's
   write larger than the one its run admitted is refused. A failed write is retried by
   the next run, a morning one included, which finds D1 still on the older feed hash.
   Afterwards it reads the hashes back, and fails for any agency whose new hash
   is not stored. Don't seed remote D1 by hand while this step runs: it plans
   its writes from hashes read at its start.

6. `scripts/check-cloudflare-usage.ts` then prints one line each for Workers CPU
   time, Workers requests, D1 rows written and D1 rows read across the account:
   the last 24 whole hours, the calendar month to date (UTC), the projected
   month, and the share of the Workers Paid allowance. The projection is the
   month to date plus the last 24 hours' rate for the days left, so one heavy
   seeding day can raise it for a night. A projection past 80%, or a metric
   printed as `UNREAD`, fails the job in its final step, after the refresh,
   deploy and D1 write. A Workers spending limit does not cover D1, so for D1
   rows this check is the only guard besides a budget alert. The analytics
   dataset counts requests that ran the Worker. Cloudflare also bills cache hits
   and static files as requests while the Worker cache is on, so read that total
   under Billing → Billable Usage. A billing period that starts mid-month
   differs from the calendar month.

7. `scripts/check-hub-stops.ts` names the interchange stops D1 lacks, reading
   about two rows for each hub stop. Any, or a failed read, fails the job in its
   final step.

`.forgejo/workflows/station-data-refresh.yml` repeats this job hourly from
07:00 to 11:00 UTC and again at 18:00 and 22:00, in the same concurrency group, so a feed
reaches riders near the start of its service day across the Americas rather than
that evening. Each run spends what the account's writes that UTC day allow, and takes, in order:

- Agencies whose recorded pending feed has taken effect, then those waiting.
- Agencies D1 holds on another feed than `main` records, as after a skipped
  deploy or a failed D1 write. This costs one D1 read. When `main` was already
  built from the current feed, only D1 is written, with no commit or deploy. D1
  is written only while production runs `HEAD`; the run fails otherwise.
- Agencies whose feed was republished since 04:00 UTC, by its `Last-Modified`
  header. Syncromatics sites rebuild theirs at local midnight, after the nightly
  run. The runs from 10:00 UTC also read every feed whose server sends no date.
  A feed that changes no stored row or schedule pack is left for the nightly
  run, so a re-zipped archive causes no deploy. So is one not yet in effect, and
  one that can't be read.
- Agencies whose much smaller feed is held back, to compare it with their live trips.
  This adds a read of each one's live feeds and its stored timetable in D1. A day
  that agrees is committed and deployed with the run's other changes.

On 2026-12-24, 73 agencies had a feed dated from 04:00 to 11:00 UTC and 188 had
none to go by. Together they were 360 MB, and 22 of them changed about 8,000 D1
rows and index entries, most of those left by a skipped deploy.

It needs the same variable and secrets as the `assets` job. Both workflows share a
`concurrency:` group, which Forgejo honours, so two runs never plan against the
same D1 state.

`.forgejo/workflows/live-timetable-check.yml` looks for what those runs missed, once a day
at 17:00 UTC, when every time zone is in service. For each agency it compares the live trips
at its stations with the trips D1 holds. If D1 lacks most of them, it downloads that
agency's published feed, and lists the agency in the same GitHub issue only when that feed has them. It writes nothing and
takes about a minute on a laptop. It needs the `assets` job's feed, Cloudflare and
`TOPOLOGY_WRANGLER_CONFIG` secrets. It skips feeds whose key it lacks and those matched by
time rather than trip ID, and can't see trips missing from a feed that several agencies share.

A manual `--db=remote` seed bypasses the date gate. If it loads a feed early,
the next run finds D1 on that feed, regenerates the station data, and
publishes its alert identities. Seed remotely only once a feed has taken
effect.

Before the first run, deploy once with `bun run deploy` so the live deployment
records a commit. The same is needed after any change that leaves it without
one: a dashboard edit, `wrangler secret put`, a rollback, a bare
`wrangler deploy`, a deploy from a modified checkout, or a skipped deploy.

The job expects both remotes to hold the same `main`. After merging a pull
request on GitHub, push `main` to Forgejo. GitHub `main` must accept the deploy
key's push, and Forgejo `main` the job token's. The job names
`joncrangle/schematic` as the GitHub repository; change it in a fork.

### What still needs a person

The committed data stays in place in each case. An agency with a problem in its own data is
listed in the GitHub issue "Agencies whose data needs attention"; the run logs have the details.

| Case | Why | Action |
| --- | --- | --- |
| An index or station list lost more than a third of its entries | A broken feed and a real cut look the same until live trips agree with the cut for a week, and some agencies publish none to compare | Nothing if the feed is partial or the count in `cut` is rising. If the cut is real and can't be shown by live trips, seed the agency and commit the result |
| A smaller timetable was accepted | The map may still draw service that ended | Remove ended lines and stations from `schematic.json`, or confirm the map is right. Check its interchanges, above all those shared with another region, and reseed them if service has returned. Then delete the agency's `cutAccepted` from `src/generated/station-data.json` and commit it |
| An index cannot be built: ambiguous train numbers, or a vendor stop or line with no single match in the feed | A guess could attach live data to the wrong stop | Correct the manifest or the parser, then seed |
| A feed or roster is unreadable for 21 days, or its calendar ended over a week ago with nothing newer | The operator moved or stopped publishing it | Find the new address, or retire the agency |
| D1 missed a write and the operator has already replaced that feed with a future one | The committed feed can no longer be downloaded | Nothing if the gap is acceptable, since the new feed applies on its first day; otherwise seed remotely |
| The daytime check names an agency | The operator republished with new trip IDs after the morning runs | Run the `Apply station data for feeds that took effect` workflow, or leave it for the 04:00 UTC run |
| A write exceeds `--d1-budget` | Only on Workers Free or the 40,000 default; the supplied workflows fit every agency | Seed remotely, or raise the budget on Workers Paid |
| New assets fail a size budget or integrity check | Shipping them could exceed Worker limits | Fix the packing |
| A new stop belongs on a hand-drawn line, or a station needs an alias or override | Map membership is editorial | Edit `schematic.json` or the overrides, then seed |
| An agency's first hub with an agency in another region | The job reads peers only for the home region and regions that already name the agency | `bun scripts/seed.ts --interchange-only` |
| `main` holds code production does not run, or the two remotes differ | The job deploys only its own commits | Deploy with `bun run deploy`, and push `main` to Forgejo |
| A credential expires, or `wrangler.jsonc` changes | Secrets are set by hand | Update the Forgejo secret |

## Opt into GitHub Actions in your own repository

This is an example you can create as `.github/workflows/topology-refresh.yml` in your own deployment repository. It is not an enabled GitHub workflow in this repository. Configure the same three secrets described above and keep the code and workflow on your repository's default branch.

The checkout commit is the official `actions/checkout` v6.1.0 commit used by the Forgejo checkout mirror. The setup-bun commit is the same official pinned ref as the Forgejo workflow.

```yaml
name: Refresh remote transit topology

on:
  schedule:
    - cron: "0 4 * * *"
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: remote-transit-topology
  cancel-in-progress: false

jobs:
  refresh:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    defaults:
      run:
        shell: bash
    steps:
      - name: Check out repository
        uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0
        with:
          persist-credentials: false
      - name: Set up Bun
        uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2
        with:
          bun-version: "1.4.2"
      - name: Install locked dependencies
        run: bun install --frozen-lockfile
      - name: Refresh assigned seed agencies
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          TOPOLOGY_WRANGLER_CONFIG: ${{ secrets.TOPOLOGY_WRANGLER_CONFIG }}
          WRANGLER_SEND_METRICS: "false"
          CI: "true"
        run: |
          set +x
          set -euo pipefail
          : "${CLOUDFLARE_API_TOKEN:?Missing CLOUDFLARE_API_TOKEN secret}"
          : "${CLOUDFLARE_ACCOUNT_ID:?Missing CLOUDFLARE_ACCOUNT_ID secret}"
          : "${TOPOLOGY_WRANGLER_CONFIG:?Missing TOPOLOGY_WRANGLER_CONFIG secret}"
          : "${RUNNER_TEMP:?Runner must provide RUNNER_TEMP}"
          umask 077
          config_dir="$(mktemp -d "$RUNNER_TEMP/topology-refresh.XXXXXX")"
          trap 'rm -rf "$config_dir"' EXIT
          config="$config_dir/wrangler.json"
          printf '%s' "$TOPOLOGY_WRANGLER_CONFIG" > "$config"
          chmod 600 "$config"
          unset TOPOLOGY_WRANGLER_CONFIG
          bun scripts/refresh-topology.ts --config="$config"
```

`ubuntu-latest` consumes GitHub-hosted CI minutes, subject to your account's allowances and billing. To avoid GitHub-hosted compute, replace it with `runs-on: [self-hosted, linux, x64, topology-refresh]` and register a suitable runner with those labels. That runner must support Node 24-based actions and Bun. Self-hosting is not a promise of zero costs; check current GitHub billing and your host's costs. Alternatively, use cron, systemd, a container scheduler, or Forgejo.

There are no PR or push triggers, credential-bearing install steps, artifact uploads, or deployment steps in this example. GitHub schedules can run late; this is a daily opportunity, not a guaranteed exact start time.

## Interpret results and handle repairs

All runners use the same weekday assignment and seven-day TTL. Only registered agencies with seed topology participate. Assignment is deterministic for the registered set and spreads agencies across weekdays; changing that set can rebalance assignments. Each daily cycle checks only that day's agencies and skips fresh topology.

The CLI uses the current time by default. Its only optional flag supplies an exact UTC ISO timestamp, for example:

```sh
bun scripts/refresh-topology.ts --config=/etc/schematic/topology-wrangler.json --scheduled-time=2026-09-30T04:00:00Z
```

Accepted timestamps have seconds and either no fractional part or exactly three fractional digits, ending in `Z`. Offsets, date-only strings, and normalized invalid dates are rejected. This flag selects the weekday and supplies the freshness clock. It does not force all agencies to refresh, bypass the TTL, replay missing days, or fetch a historical feed. Use manual seeding for an urgent update or repair rather than overriding the clock. The CLI has no initial-seed or force flag.

| Result         | Meaning                                                                 | Operator action                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skipped`      | Topology is still fresh                                                 | None                                                                                                                                                                         |
| `needs-seed`   | The agency has no stored topology                                       | Run a targeted manual seed; automatic refresh does not fetch feeds or provision that partition                                                                               |
| `unchanged`    | Matching archive/configuration hash or effectively identical projection | None; remote D1 receives only the one-row sync stamp, with no schema writes or import                                                                                                 |
| `updated`      | The remote projection changed                                           | Review any moved-stop warnings; only changed rows and required metadata are written                                                                                          |
| `refreshed`    | The self-hosted source completed its sync                               | Completion alone does not mean rows changed                                                                                                                                  |
| Publisher failure | The feed URL or its archive is unusable | Usually none: it warns, keeps the stored topology, and lists the agency in `sourceFailedAgencyIds` |
| Agency failure | An error on your side, or a publisher failure gone stale | Check credentials, network, and feed health; a refused download logs its HTTP `status`, and a failed Wrangler command a redacted `reason`; other assigned agencies still run |

A publisher failure is an HTTP error, timeout, DNS, TLS, or connection failure, or an invalid or oversized archive. It becomes an agency failure when the agency's last successful refresh is more than 21 days old (three missed weekly runs) or has never been recorded.

The remote CLI exits nonzero for invalid input, a cycle-level failure, any agency in `failedAgencyIds`, or a run in which every attempted feed failed, which points at the runner. `needs-seed` is a warning, not a failure exit. Automatic retry is at the agency's next weekly opportunity, not the next daily cycle.

Each successful run of this CLI stamps `topology_meta.last_sync`, including one that found nothing to change. The Forgejo asset job does not: it writes D1 only when a feed changed, so with that job alone `last_sync` dates the last feed change rather than the last check. That stamp is the only write of an unchanged refresh. Request reads remain write-free. Existing warm topology caches can serve older data for up to ten minutes after a write.

Manual seeding is the authority for initial population, emergency changes, and destination repair. Verification ignores stored destination hash metadata and compares actual rows, even when that metadata contains invalid JSON. It still writes only differences. Use `bun scripts/seed.ts --agency=AGENCY_ID --db=sqlite` for self-hosting or `--db=remote` for configured remote D1.

Topology refresh changes database topology only. It does not regenerate compiled `stationIndex` or regional interchanges; the Forgejo asset job does, together with D1. Without that job, after moved-stop warnings, regenerate in your operator checkout, review and commit the generated changes, then deploy them through your normal process:

```sh
bun scripts/seed.ts --agency=AGENCY_ID --db=sqlite
bun scripts/seed.ts --interchange-only
```

The interchange command requires the relevant local agency databases to be populated. See [ADR-0005](../adr/0005-surface-topology-reads-and-refresh.md) and [ADR-0009](../adr/0009-two-database-storage-topology.md#incremental-seeding) for the refresh and storage rules.
