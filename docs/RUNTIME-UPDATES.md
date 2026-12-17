# Runtime updates

The provider installs Google Antigravity ACP separately from the npm package. Managed installations default to automatic runtime updates and check at most once every 24 hours when Antigravity is first used. External executables selected through `AGY_ACP_BIN`, `~/.local/bin`, or `PATH` are never replaced.

## Trust model

The official ACP registry identifies Google's current release and download URLs, but not every distribution includes checksums. The provider therefore does not execute a registry artifact based on the registry URL alone.

`runtime-manifest.json` is an Ed25519-signed release catalog containing, per platform:

- the exact `dl.google.com` archive URL;
- archive SHA-256 and decoded byte size;
- the only two permitted archive member names and their exact sizes;
- launch arguments.

The installer verifies the signature using the public key embedded in the package, limits metadata response sizes, checks that the signed archive URL agrees with the official registry when both identify the same version, downloads into a private staging directory, enforces archive hash and size, rejects extra or unsafe ZIP members, and starts the extracted binary. It activates the immutable hash-named release only if ACP `initialize` reports protocol 1, agent name `antigravity-acp`, and the signed version. The prior release remains available while the `current` pointer changes: a symlink is replaced in one atomic rename on Linux and macOS, while a legacy `current` directory or a Windows junction is moved aside and swapped in two renames (restoring the old pointer if the second fails).

This follows the important installation properties used by T3 Code's open-source Antigravity integration: immutable hash-addressed releases, exact archive/member sizes, strict extraction, pre-activation ACP validation, and a separate active pointer. T3 Code also pins reviewed release metadata rather than blindly executing the newest registry URL.

## Modes

```text
/antigravity-acp updates automatic
/antigravity-acp updates notify
/antigravity-acp updates manual
/antigravity-acp update
```

- `automatic` checks for a newer signed release in the background, at most once a day, and installs it without delaying the current turn; managed ACP processes opened after the install use it.
- `notify` checks and reports an available signed release without installing it.
- `manual` performs no background update check; `/antigravity-acp update` forces one.

If the registry is unavailable, a working managed runtime remains usable. A first installation requires the official registry to be reachable; later checks may use cached registry metadata and the bundled or cached signed manifest. If the official registry is newer than the signed catalog, both automatic setup and explicit updates can install the latest approved release instead. Explicit updates report the pending upstream version through the progress callback. Signature, archive hash/size, extraction, and ACP identity checks remain mandatory; the unapproved release is never downloaded or executed. An already newer managed runtime is retained, never downgraded.

## Programmatic bootstrap during catalog lag

`checkAntigravityAcpUpdate(true)` reports `latestVersion` (upstream), `approvedVersion` (the selected signed release), and `approvalPending` (upstream is newer than the signed catalog). `approvalPending` is advisory: it does not mean that `approvedVersion` cannot be installed. Bootstrap adapters should not abort solely because it is true, even when no managed runtime exists.

```typescript
const status = await checkAntigravityAcpUpdate(true);
if (status.managed && status.updateAvailable) {
  // Rechecks metadata and installs only an approved release, even during catalog lag.
  await updateAntigravityAcpRuntime(onProgress);
}
```

For setup rather than an explicit forced update, `ensureAntigravityAcpReady(onProgress)` also supports this signed-release fallback. External runtimes remain owned by their own installer.

## Publishing new runtime metadata

The scheduled `update-runtime-manifest.yml` workflow checks the official registry daily. For a new compatible two-file ZIP release, it downloads every platform archive, computes SHA-256 and decoded archive size, verifies the exact two-file layout, records member sizes, signs the updated catalog, tests signature verification, and commits only `runtime-manifest.json` on a dedicated automation branch. It opens a PR, explicitly dispatches CI on that branch, and merges only after both supported Node checks pass on the exact PR head through normal main-branch protection. It never pushes directly to main or bypasses checks. See [MAINTENANCE.md](MAINTENANCE.md) for permissions and safe publication checks.

When the registry lists the native Antigravity CLI instead, the updater reports the release as pending managed support and leaves the signed catalog unchanged. Native tarballs and Windows executables are not downloaded, signed, or published by this workflow. Existing clients keep their approved ZIP fallback, and an independently installed native CLI remains a separate runtime option. Unexpected or mixed native package metadata still fails the refresh.

The repository must define the Actions secret `ACP_RUNTIME_MANIFEST_PRIVATE_KEY` containing the Ed25519 private key corresponding to the public key in `src/acp/runtime-manifest.ts`. The private key must never be committed.

For a manual refresh:

```bash
npm run refresh:runtime-manifest
ACP_RUNTIME_MANIFEST_PRIVATE_KEY_PATH=/secure/path/runtime-manifest-private.pem \
  npm run sign:runtime-manifest
npx vitest run test/runtime-manifest.test.ts
```

Changing the signing key requires an npm provider release containing the replacement public key and a transition plan for installed clients.
