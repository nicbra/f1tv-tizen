# Releasing

Set these repository **Actions secrets**:

| Secret | Value |
| --- | --- |
| `TIZEN_AUTHOR_CERT_BASE64` | Base64 contents of `~/tizen-studio-data/keystore/author/f1tv-author.p12` |
| `TIZEN_AUTHOR_PASSWORD` | Contents of `.cert-password` |

And this repository **Actions variable**:

| Variable | Value |
| --- | --- |
| `DIAG_SERVER` | The diagnostics server's base URL, `https://<host>/diag/v1` (no trailing slash) |

The release build writes it into `app/js/diag-build.js`; it is never committed. Without it the release sends no
diagnostics or crash reports (the build prints a warning). Variables aren't masked in Actions logs: anyone who can
read the logs can see it, and it is in every published package and bundle.

Keep the same author key for every release. Samsung TVs compare only the author key on an update, so the
certificate's details and dates may change: `scripts/renew-author-cert.sh EMAIL [NAME]` reissues it with the same key
(then update `TIZEN_AUTHOR_CERT_BASE64`). A certificate from `tizen certificate` has a new key, which installed TVs
refuse; users would have to uninstall and lose their login. The TV also accepts expired author certificates.

Back up the certificate, its password and the
bundle private key together in secure offline storage. Never put private keys or test keys in Git.
Only the `sign` job receives `BUNDLE_SIGNING_KEY`; the build job gets the author certificate. Only
`publish` gets `contents: write` in the release workflow. GitHub's built-in token handles publishing;
the SDK supplies its distributor certificate.

## Set up bundle signing once

Create the GitHub Actions environment **bundle-signing**. Add the maintainer as a required reviewer
(and prevent self-review where available). Move `BUNDLE_SIGNING_KEY` out of repository secrets and
into this environment's secrets; its value is an Ed25519 PKCS#8 PEM private key or base64 32-byte seed.
Delete the repository-level copy. A pushed tag alone must never receive the signing key: review the
pinned commit and build artifacts before approving the `sign` job.

The bundle key already exists: the maintainer keeps it in `~/.config/f1tv-tizen/bundle-signing-key.txt`
(back it up offline), and its public half is the `f1tv-2026` entry in `shell/config.js`. Don't generate a
new one for a release: TVs trust only the public keys their installed package ships. The steps below are
for a fork or a planned key rotation. On the maintainer's machine, outside the checkout/sandbox:

```sh
umask 077
node /path/to/f1tv-tizen/scripts/generate-bundle-key.js > /secure/offline/f1tv-bundle-key.txt
```

The first line contains the private secret: store its value as the `bundle-signing` environment secret
`BUNDLE_SIGNING_KEY`. The second line prints the public-key map entry for `shell/config.js`.
Commit only the public part. Signing and verification fail clearly while the key is a placeholder;
signing also fails if the secret is absent or does not match. `BUNDLE_KEY_ID` defaults to `f1tv-2026`.
For rotation, ship the new public key in a manually installed shell first and retain the old public
key for rollback, then start signing with the new key.

## Tag → test on a TV → promote

Commit and push the intended changes, then tag a plain numeric version:

```sh
git tag v0.2.0
git push origin v0.2.0
```

**Build release** resolves the tag once in `test` and exports the tested commit SHA. Build, sign and
publish check out that SHA and reject a tag that has moved; package assembly also uses the pinned SHA.
The workflow tests it, builds both packages and one shared bundle, waits for signing approval, signs
and verifies the bundle, uploads all assets to a draft, then publishes it as a **prerelease**.
Before any GitHub call, publishing verifies the bundle signature/archive/files, both package checksums,
and that the signed manifest version equals the tag version. The tag's
version is stamped into the package; `app/config.xml` stays `0.0.0` in the repository. Versions never
have a beta suffix: Tizen requires `x.y.z`. The install scripts must be on the default branch before
releasing because the README commands download them from there.

Assets: `F1TV.wgt`, `F1TV.wgt.sha256`, `bundle-X.Y.Z.tar`, `bundle.json` and `bundle.json.sig`.
The signature authenticates the exact UTF-8 manifest bytes, including its trailing newline.

A tag is published as a prerelease (a test version in the app). TVs take full releases only, unless
Test versions is turned on in the app (account → Version, type 1 2 3 4 5): then they take the newest
compatible prerelease or full release. `bash install.sh --staging` (`install.ps1 -Staging`) installs
the newest release including prereleases once; the TV stays on full releases unless Test versions is
on. Packages built for prereleases (`F1TV-staging.wgt`, until v1.2.1) take them whatever is chosen.
Test on a TV with Test versions on, then run **Actions → Promote release → Run workflow**, input
`v0.2.0`, or locally:

```sh
GH_REPO=nicbra/f1tv-tizen scripts/promote-release.sh v0.2.0
```

Promotion requires a published prerelease with all five assets and marks it full/latest. It never
rebuilds, re-signs or replaces assets. Stable TVs and default installers can then pick it up.

A retry through **Build release → Run workflow**, input the tag, may replace assets only while the
release is still a draft. Published releases are immutable to these scripts. For a bad prerelease,
publish the next patch version; never repair its assets in place. There is no revoke input on
promotion: add versions to the JSON array in `scripts/revokes.json` and commit it before tagging.
Every release includes the full list in its signed manifest. Never remove entries. `BUNDLE_REVOKES`
is only supported by `scripts/build-test-bundle.js` for local fixtures. Ship a compatible recovery
bundle when revoking an active version. Stable TVs receive the revocation once that release is promoted.

## Local builds and checks

With the Tizen author profile configured, build an existing tag, then sign and verify separately:

```sh
scripts/build-release.sh v0.2.0
# Load BUNDLE_SIGNING_KEY from secure storage into the environment for this command only.
node scripts/sign-bundle.js build/bundle.json
node scripts/verify-bundle.js build/bundle.json
```

The build writes both WGTs, checksums and unsigned bundle assets to `build/`, using only tagged
`app/`, `shell/` and build tooling; local overrides never enter a release. Verification uses the
public key(s) in `shell/config.js` and checks archive size/hash, safe paths and every file hash.
The signed WGT trusts its built-in bundle; downloaded bundles always need an Ed25519 signature.

Development builds default to updates off, including ignoring old downloads. Use
`UPDATES=stable scripts/deploy.sh build` or `UPDATES=prerelease scripts/deploy.sh build` to follow
real releases while running a working-tree build; `UPDATES=off` is the default. An existing
`local/app/launcher-build.js` always wins: remove it to use `UPDATES`. It can enable updates, set
`source` to a local directory's HTTP base URL and add test public `keys`. That source must serve
`bundle.json`, its signature and its archive. See [LAUNCHER.md](LAUNCHER.md#tv-checks-claude) for the
local test-source and TV checks.

## When to raise SHELL_LEVEL

Raise `SHELL_LEVEL` in `shell/config.js` when a bundle requires a config.xml change (privileges,
CSP, access, app/service IDs), signing-key/updater/service-loader change or new boot API. Preserve
older bundle contracts for rollback. Add the normalized config.xml SHA-512 to
`shell/config-hashes.json` under the new level; the launcher test defines normalization.
Bundle `minShell` defaults to this level. The first launcher package and later required shell
increases need manual installation. Never change `minShell` on an already published release.
