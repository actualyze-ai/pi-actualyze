# Contributing to pi-actualyze

This document covers the development workflow, the architecture of the
provider, and the invariants that must not regress.

## Prerequisites

- Node.js 22.22.1 or newer for development, because the pre-commit hook's
  lint-staged requires it (CI runs 22 and 24; the published package itself
  supports 22.19.0 or newer)
- npm (ships with Node)
- A [pi](https://github.com/earendil-works/pi) checkout or installation of
  1.0.0 or newer if you want to exercise the extension end to end

## Setup

```bash
git clone git@github.com:actualyze-ai/pi-actualyze.git
cd pi-actualyze
npm install
npm run check
```

`npm install` also installs the git hooks (husky). `npm run check` runs the
complete offline gate: typecheck, lint, format check, tests, build, and a
dry-run pack inspection. It must pass before any push.

To load your checkout in pi without touching your pi settings:

```bash
pi --no-extensions -e .
```

## Development workflow

| Where                        | What runs                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `pre-commit` hook            | Biome lint/format on staged files (lint-staged)                                                                                |
| `pre-push` hook              | `npm run check`                                                                                                                |
| CI (`ci.yml`)                | `npm ci`, `npm run check` and `npm audit signatures` on Node 22 and 24, the [load test](#load-test), actionlint and zizmor     |
| CI (`codeql.yml`)            | CodeQL for JavaScript/TypeScript and the workflows, on every change and weekly                                                 |
| CI (`dependency-review.yml`) | Blocks pull requests that add denied, disallowed-license or moderate-or-worse vulnerable dependencies                          |
| CI (`vuln-scan.yml`)         | Daily audit, signatures and provenance check. Scheduled failures open or update a `vuln-scan` issue                            |
| CI (`compat.yml`)            | Daily tests against pi's pinned, `latest`, and `next` releases; failures open a `compat` issue                                 |
| CI (`contract-tests.yml`)    | Daily `npm run test:contract` against a live endpoint from the `contract-tests` environment                                    |
| CI (`scorecard.yml`)         | OpenSSF Scorecard, weekly and on pushes to `main`                                                                              |
| CI (`release.yml`)           | On `v*` tags: the release checks and the [load test](#load-test), then `npm publish` and a draft GitHub Release after approval |
| CI (`finalize-release.yml`)  | Run by hand after the release: checks the npm version and the draft, then publishes the draft                                  |
| Never automatically          | Live tests (`npm run test:live`), which spend real credentials and money                                                       |

Every workflow is a thin caller of a reusable workflow in
[actualyze-ai/oss-workflows](https://github.com/actualyze-ai/oss-workflows), pinned
by commit SHA. The one exception is the load test job in `ci.yml`. Read that
repository's README before changing a caller.

Pull requests run no dependency audit. Dependency review blocks a pull request
that adds a dependency with an advisory of moderate or higher severity.
Dependabot alerts and security updates cover advisories in the rest of the tree.
The release workflow and the daily scan audit the full tree and fail on any
advisory of moderate or higher severity, so an advisory blocks a publish until
it is fixed.

## Dependency overrides

`overrides` in `package.json` replace the versions that
`@earendil-works/pi-coding-agent` pins for five packages with ranges that the
lockfile resolves to versions without the advisories below. npm reads
`overrides` only from the root project, so they change only this repository's
development tree. People who install this package get pi's own pins. The key
names pi-coding-agent without a version, so the overrides keep applying when
Dependabot moves the pi packages. After removing one, check that
`npm ls <package> --all` shows no affected version and that
`npm audit --audit-level=low` passes.

- `brace-expansion` ^5.0.13. pi-coding-agent 1.10.0 through 1.12.0 pin
  brace-expansion 5.0.12, which
  [GHSA-6jwq-xf8q-xcwh](https://github.com/juliangruber/brace-expansion/security/advisories/GHSA-6jwq-xf8q-xcwh)
  (high, fixed in 5.0.13) affects. The brace-expansion repository publishes it,
  but as of December 2026 the GitHub Advisory Database does not list it, so
  `npm audit` does not report it. Remove the override once a pi release pins
  brace-expansion 5.0.13 or later and the lockfile has that release.
- `cross-spawn` ^7.1.1. pi-coding-agent and pi-mcp 1.7.0 pin cross-spawn
  7.0.6, which GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh (high) and
  GHSA-w3gc-668g-rf8f (high) affect. pi-coding-agent and pi-mcp 1.8.0 pin 7.1.2
  ([earendil-works/pi#12780](https://github.com/earendil-works/pi/pull/12780)).
  Remove the override once the lockfile has pi-coding-agent 1.8.0 or later.
- `minimatch` ^11.0.31. pi-coding-agent 1.10.0 pins minimatch 11.0.9, and
  1.11.0 and 1.12.0 pin 11.0.13. GHSA-p9q2-3w37-w9wr (moderate, fixed in
  11.0.25) affects both. The override's floor also fixes
  [GHSA-j45f-28x4-x885](https://github.com/isaacs/minimatch/security/advisories/GHSA-j45f-28x4-x885)
  (low), which affects 11.0.0 through 11.0.30. The minimatch repository
  publishes it, but as of December 2026 the GitHub Advisory Database does not
  list it, so `npm audit` does not report it. Remove the override once a pi
  release pins minimatch 11.0.31 or later and the lockfile has that release.
- `semver` ^7.8.6. pi-coding-agent 1.7.0 through 1.11.0 pin semver 7.8.5, which
  GHSA-rfgr-cjwv-66j6 (moderate, fixed in 7.8.6) affects. pi-coding-agent 1.12.0
  pins 7.8.6. Remove the override once the lockfile has pi-coding-agent 1.12.0
  or later.
- `undici` ^8.14.1. pi-coding-agent 1.6.0 through 1.9.0 pin undici exactly to
  8.12.4. [undici 8.14.1](https://github.com/nodejs/undici/releases/tag/v8.14.1)
  fixes 13 advisories that affect 8.12.4, among them GHSA-8gc2-q8ww-ghwg and
  GHSA-5p8q-mfqp-v63m. Every 8.x release below 8.14.1 is affected by at least
  one of them. The undici repository publishes them, but as of December 2026
  the GitHub Advisory Database does not list them, so `npm audit` does not
  report them. The pin was reported in
  [earendil-works/pi#12836](https://github.com/earendil-works/pi/issues/12836),
  which was closed without a fix. The override also keeps the development tree
  on the same undici as this package's own `undici` dependency. Remove the
  override once a pi release pins undici 8.14.1 or later and the lockfile has
  that release.

## Architecture

The package registers one dynamic `Provider<"openai-completions">` with pi.
Six small modules under `src/`:

| Module         | Responsibility                                                                   |
| -------------- | -------------------------------------------------------------------------------- |
| `constants.ts` | Provider ID, env var and flag names, the default target, limits                  |
| `endpoint.ts`  | Server address, target-label and base URL validation, canonical base URLs        |
| `transport.ts` | Guarded fetch, retries, deadlines, bounded reads, redaction                      |
| `catalog.ts`   | Fail-closed `/models` parsing and model conversion                               |
| `client.ts`    | Thin composition: guarded fetch + `getJson` + `parseCatalog`                     |
| `provider.ts`  | Endpoint resolution, auth hooks, refresh lifecycle, catalog state, stream guards |
| `index.ts`     | Extension entry: the server flags, catalog fetch at load, registration           |

Data flow for a catalog refresh:

```mermaid
flowchart LR
    piCore["pi refresh<br/>(2 phases)"] --> refresh["provider.refreshModels"]
    refresh --> config["resolve configuration<br/>(credential, env, last)"]
    config --> restore["restore stored catalog<br/>(baseUrl-scoped)"]
    restore --> fetch["guarded GET /models"]
    fetch --> parse["parseCatalog<br/>(fail-closed)"]
    parse --> publish["context.publish<br/>(generation-gated)"]
```

Key behaviors, each backed by tests:

- **Production unless something names a server** (`provider.ts`): when no
  stored credential pins an endpoint, it comes from the `--actualyze-url`
  flag (which replaces `ACTUALYZE_URL`), the `--actualyze-target` flag
  (which replaces `ACTUALYZE_TARGET`) and `ACTUALYZE_OPENAI_BASE_URL`. Every
  value that is set must name the same endpoint. With none set the endpoint
  is production (`app`), for login and for a key from the environment alike.
  A `-` target names nothing and keeps that default from applying, whether
  it is ambient or saved. A disagreement or an invalid value leaves no
  configuration rather than production, so nothing is sent. The catalog
  fetch while pi loads takes a stored credential's key only together with
  the endpoint that credential names.
- **Login** (`provider.ts`): login prompts only for the API key and names
  the host in the prompt. It resolves the endpoint the same way before the
  prompt, and a `-` target with nothing else fails login. Login never asks
  for an endpoint. It saves `ACTUALYZE_TARGET` for a label or the default
  and `ACTUALYZE_OPENAI_BASE_URL` for a server address or base URL.
  pi-actualyze 3.x reads both.
- **Endpoint validation** (`endpoint.ts`): a server address is read as
  Actualyze Desktop reads one. It is `https://host[:port]` or a bare host
  read as `https://`, with nothing after the host and port, and it maps to
  `<origin>/openai/v1`. A target is exactly one ASCII DNS label and maps to
  `https://<target>.actualyze.ai/openai/v1`. A base URL is absolute, has no
  credentials, query, or fragment. All three use HTTPS, or plain HTTP to
  `localhost`, `127.0.0.1`, or `[::1]`. Test-only endpoints are injected
  through options, never through relaxed validation.
- **Guarded transport** (`transport.ts`): every request, including
  inference, goes through a fetch wrapper that requires HTTPS (or plain
  HTTP when the configured base is loopback), the exact configured origin,
  and paths under the base URL's path; rejects all redirects
  (301/302/303/307/308); and redacts the API key and authorization header
  from every error path, including provider error bodies and headers.
- **Direct loopback HTTP** (`transport.ts`): pi installs undici's
  `EnvHttpProxyAgent` as the global dispatcher, which would send plain HTTP,
  key included, to `HTTP_PROXY` unless `NO_PROXY` lists the host. Plain
  HTTP requests therefore carry their own undici `Agent` as the fetch
  `dispatcher`; it reads no proxy variables, and its `lookup` fails unless
  every address a name resolves to is loopback. HTTPS requests stay on the
  global dispatcher, proxy included. This is the package's one runtime
  dependency, `undici`: Node exposes no public `Agent`, and the extension
  cannot import pi's copy.
- **Fail-closed catalog** (`catalog.ts`): one malformed, duplicate, or
  unsafe entry rejects the whole generation. The previous generation stays
  intact. There is no partial publication.
- **Sentinels, not guesses**: missing limits become documented pi schema
  fallbacks (128,000 context / 16,384 output), and a model with no listed
  cost keeps `0` costs, an unknown-price sentinel. The one estimate is a
  missing cache rate, which is derived from the listed input rate (see the
  README's Pricing section). PDF/audio/video advertisements are not mapped
  to pi modalities.
- **Endpoint-scoped cache** (`provider.ts`): a persisted catalog is restored
  only when every model's `baseUrl` matches the currently resolved endpoint.
  Mismatches are discarded, not displayed.
- **Stream guards** (`provider.ts`): before dispatch, a request is refused
  when the catalog attributes the model ID to another endpoint, when the
  model object's base URL does not match the active endpoint, or when the ID
  is absent from a non-empty discovered catalog.
- **Request attribution** (`provider.ts`): inference requests carry an
  `X-Actualyze-Request-Metadata` header naming pi as the agent and the pi
  session as the run. A header the user already set, under any letter case,
  is left alone, and a session id outside Actualyze's value rules is
  dropped, because a malformed header fails the request.

## Subtleties worth knowing before you edit `provider.ts`

Understand these before changing the refresh or auth code.

**pi refreshes in two phases.** Phase 1 is cache-only and runs with the
_stored_ credential, which is `undefined` for users configured purely via
environment variables. Phase 2 resolves auth (calling the provider's
`resolve()`) and allows network. `refreshConfiguration` therefore resolves
field by field: stored credential first, then the ambient sources (the
server flags and `process.env`, else production), then the last resolved
configuration. Without the env fallback, ambient-only users would never
restore a cached catalog offline.

**Read the server flags lazily.** pi parses extension flags after the
extension factory returns, so `index.ts` passes getters rather than values.
The provider calls them on every login, check, resolve and refresh. pi also
runs its startup cache-only refresh before it applies flag values, so while
`getFlag()` is still undefined the getters fall back to pi's own `parseArgs`
over `process.argv`. Without that fallback, a key-only environment started
with `--actualyze-url` would resolve production at startup and restore none
of the selected server's cached catalog. The getters also catch `getFlag()`
throwing on a stale extension runtime (after `/reload`), because the old
provider can stay registered and its `check()` must not throw.

The fallback reads the CLI's argv, so it does not see flag values that an
SDK host passes through `extensionFlagValues`; those still arrive after the
startup refresh. SDK hosts should select a server with `ACTUALYZE_URL` or
the `url` option of `createActualyzeProvider` instead.

**`check()` must never throw.** pi runs every provider's availability check
in one `Promise.all`; a single throwing `check()` blanks the model picker
for all providers. Validation errors from stored credentials are caught in
`check()` and surfaced later through `resolve()`, which fails only the
request that needs the credential.

**pi rewrites `model.baseUrl` before calling `stream()`.** The runtime
replaces the model's base URL with the resolved auth URL, so a naive
`model.baseUrl !== activeBaseUrl` comparison can never fire through the
real pipeline. The catalog-attribution check (look up the ID in the
in-memory catalog) is the guard that actually works; the direct comparison
is kept for direct provider use only.

**pi chooses the model before any network refresh.** `resolveCliModel`
looks `--provider actualyze --model <id>` up among the models pi holds after
its cache-only startup refresh. A start without `--model` picks its model
from the same snapshot. Nothing chooses again when the network refresh lands.
With nothing cached, a `--model` run therefore fails with an unknown
provider. A plain start on a stored key opens on another provider's model or
none. The extension factory is the last extension code pi awaits before
that choice. So when pi's argv names an Actualyze model, or pi's `auth.json`
holds an Actualyze API key, `index.ts` awaits `primeCatalog()`, a fetch
staged like a login catalog.

With a stored credential that names a key and an endpoint, `primeCatalog()`
takes both from it alone, so the key never reaches an endpoint that only a
flag, the environment, or the default names. Every later refresh lets stored
fields win over the environment, so this is the configuration pi's startup
refresh resolves too. Without a stored credential, the environment alone
names the configuration, with production as its default. A credential that
lacks an endpoint of its own counts as none for a run that names a model,
which keeps the environment's own key and endpoint. When the stored entry
holds any server setting or any value that is not text, even beside a `!` or
`$` key, that fetch gets no default. On any other start such a credential sends
nothing.

A key the command line passes with `--api-key` and `--provider actualyze`
replaces the stored credential in `primeCatalog()` and in each refresh until
pi itself passes that key, bare and without a server setting, to a refresh.
pi does so once it applies its runtime override after its startup refresh. A
saved login that holds the same key with a server of its own does not count,
and neither does pi's network phase, which passes the key with the endpoint
env `resolve()` returned. From then on pi's credential decides, so `/logout`
drops the key here as it does in pi. The handoff and the drop are read only
from pi's cache-only phase, where pi passes its credential as it holds it.
The drop is recorded for the process, so a later load of the extension for
the same command line leaves the key out: `/reload` keeps pi's model runtime,
whose override `/logout` removed, and `/new`, `/resume` and `/fork` after a
`/logout` do not take the key either. Without a `/logout`, those commands
take the key again, as pi applies it again in their fresh runtime. If pi
never applies the key, for example because the provider has no models, it
keeps standing in for pi's credential. The key goes to the endpoint the flags
and the environment name, else production. An `actualyze/` model prefix
alone does not count, because another provider can own a model ID with that
prefix and pi would hand the key to that provider.

`index.ts` reads the credential with pi's exported `readStoredCredential()`,
which leaves the key as written. When pi reads a key itself, it runs one
that starts with `!` as a shell command and expands `$NAME` in others. The
extension does neither, so such a key counts as no stored credential.

The fetch is skipped when `PI_OFFLINE` is set. A failed fetch leaves the
catalog empty without failing the extension load. The fetch is also skipped
when pi's cache would restore a catalog for that endpoint that lists the
exact model ID, or any catalog for it when argv names no model. pi exports no
reader for its models store, so `index.ts` reads `models-store.json` in
`getAgentDir()` itself. A file it cannot read or parse counts as no cache,
which costs only the fetch. A run that names a model cannot start without
the catalog and keeps the full request budget. Any other start gives the
fetch `STARTUP_CATALOG_BUDGET_MS`, because failing leaves pi where it would
have started anyway. Both files are read from the CLI's agent dir, which an
SDK host that passes its own credential or models store does not use.

**`pendingCatalog` is cleared only by a matching publish.** Login and
`primeCatalog()` install the fetched catalog in memory and stage it for
persistence; the next refresh that resolves the same base URL and key
persists it, which for a primed catalog is pi's cache-only startup refresh.
A refresh holding a stale credential can still be in flight when login
completes, and pi does not supersede it until the post-login credential
sync. If the mismatch path cleared the pending catalog, that stale refresh
could destroy a fresh login's catalog. Instead, mismatched refreshes fall
through and publish whatever is correct for their configuration, and the
pending catalog survives until a refresh with the matching credential
consumes it. The tradeoff: after a genuine endpoint switch, or when a stored
login wins over the environment a catalog was primed with, the pending
entry is retained as dead weight, and if auth later returns to the exact
pending endpoint and key, the staged snapshot is republished once before
the next network refresh replaces it.

**Generation gating is the concurrency backbone.** `context.publish()`
runs its `update` callback only when the calling refresh is still the
current generation. Any state change that must not be applied by a
superseded refresh belongs inside `update`, not before the publish call.

## Caveats

- **Print mode and `--list-models` never refresh.** pi restores the saved
  catalog at startup without network, and only interactive mode, RPC mode,
  and `/login` fetch a new one. The one fetch outside those is the
  extension's own `primeCatalog()` while pi loads, described above.
  When the key and endpoint come only from the environment, pi's startup
  can also select no model in `pi -p` without `--model`: the refresh that
  native provider registration starts races the one startup awaits. A
  stored credential or an explicit `--model` avoids it.
- **Costs are estimates.** Actualyze lists rates in US dollars per million
  tokens, the unit pi uses. Each rate is the highest among the key's
  reachable routes, and a missing cache rate is derived from the input rate.
  A model with no listed cost shows `0`, an unknown-price sentinel, not free
  inference.
- **Advisory capability flags.** `streaming: false` and `tool_use: false`
  in the Actualyze catalog are advisory. Models are never filtered on these
  flags; a model-specific incompatibility belongs in an explicit
  compatibility rule, not a catalog filter.
- **`models.json` `models` entries are not supported; `modelOverrides` is.**
  Manually defined Actualyze models are refused by the stream guard because
  the provider's discovered catalog is authoritative. pi applies
  `providers.actualyze.modelOverrides` on top of the discovered models
  without changing their id or base URL, so the guard accepts them;
  `test/models-lifecycle.test.ts` covers this through pi's real runtime.
  While the catalog is empty, any `providers.actualyze` entry makes pi send
  a stream for a model the session already holds through its built-in
  OpenAI Completions code instead of this provider, so the guarded fetch,
  the target guard, and the attribution header do not apply to it.
- **The prepare script tolerates a missing husky.** `pi install git:...`
  runs `npm install --omit=dev` in the clone, which still executes
  `prepare`. The script swallows only `ERR_MODULE_NOT_FOUND` so hook
  installation is skipped in production installs but real failures still
  surface.

## Code style

- TypeScript strict mode; no `any`.
- Biome for lint and formatting (`biome.json`); tabs, 120-column lines.
- `npm run format` fixes formatting; `npm run lint` checks lint rules.

## Testing

```bash
npm test            # offline suite (excludes test/live.test.ts)
npm run test:live   # explicit, credential-gated live tests
npm pack            # packs the tarball and load-tests it in pi
```

Tests derive from decision logic and error paths, not coverage targets.
`test/models-lifecycle.test.ts` drives pi's real `ModelRuntime` rather than
hand-rolled contexts; prefer that pattern for lifecycle behavior, because
some behavior (pi rewriting auth before `stream()`, two-phase refresh
ordering) is only reachable through the real runtime. The offline suite
must stay hermetic: `test/setup.ts` clears ambient `ACTUALYZE_*` variables
so a developer's exported live credentials cannot leak into assertions.

Security-sensitive paths have dedicated tests: redirect blocking with
proof that no second request carries credentials, redaction of keys from
every error path, a secret scan of the packed artifact, and hostile
catalog inputs (control characters, dot segments, oversized and
non-encodable IDs).

### Load test

The offline suite runs pi on the source tree, so it can't notice a package that
was packed without a file or a dependency it needs. `npm pack` checks that. Once
it has written the tarball, npm runs `test/load/load-test.ts` as the `postpack`
script. A failure there makes `npm pack` fail.

The test installs the tarball with `pi install` in clean copies of the oldest pi
that the peer dependency range accepts and of npm's `latest`. In each copy pi
itself must show that the extension works.

- `pi list` shows the package at the packed version.
- `pi --help` lists the flags that the extension registers.
- `pi -p` prints the answer of a mock Actualyze server that the test starts.
- `pi --list-models` lists that server's model.

pi skips a package whose entry file is missing without printing an error. The
test therefore also installs a copy of the tarball without that file and fails
if pi seems to load it.

The release workflow packs with `npm pack` in its build job. A failed load test
stops that job before it uploads the tarball, so nothing is published. The
publish job then publishes the same tarball that passed. CI runs the same
command on every pull request. Because the test uses npm's `latest` pi, a broken
pi release can fail it without a change here.

npm skips the test when scripts are off. The `load test` job fails if the test
didn't run. So does `npm run check`, which the release runs before it packs, if
the `postpack` script is missing or `.npmrc` sets `ignore-scripts`. Neither sees
a `--ignore-scripts` flag inside the shared release workflow. When you move the
`oss-workflows` pin, check that `release-npm.yml` still packs without it.

To run the test locally, run `npm pack` on macOS or Linux. It needs direct
access to the npm registry but no API key. Everything it installs and writes
goes into a temporary folder that it removes at the end. pi starts with an empty
environment and its own home folder. Your pi installation, settings and running
sessions are not involved. `npm pack` leaves `pi-actualyze-<version>.tgz` in the
current folder, which git ignores. `npm pack --ignore-scripts` packs without the
test.

## Commit messages

Conventional Commits: `<type>(scope): <summary>` with an imperative,
specific summary and no trailing period. Add a body with bullet points when
the summary alone is ambiguous; wrap body lines at 72 characters.

## Pull requests

- `npm run check` must pass locally (the pre-push hook enforces this) and
  in CI on both Node versions.
- Changes to the refresh lifecycle, auth hooks, transport guards, or
  catalog validation need tests that fail without the change.
- Never include credentials, live API captures, or `.env` files. The pack
  test scans the published file list for secret-shaped content, but that is
  a backstop, not permission.
- Public contract changes (exported symbols, CLI-visible behavior,
  configuration) must update the README and this guide.
