# Building the Windows installer

Extract the official Node.js 24.24.0 win-x64 ZIP and NSIS 3.11 portable compiler to separate folders. Use the build script from a checkout of the release commit.

```powershell
& "$nodeDir/node.exe" --test
& "$nodeDir/node.exe" windows/build.mjs "$nsisDir/makensis.exe" $nodeDir
```

The builder writes the installer and its SHA-256 checksum to the project's `release/` folder. It packages an explicit list of committed files, verifies the runtime executable and license against pinned SHA-256 digests, and stages them in a temporary directory. The NSIS distribution notice is in [NSIS-COPYING.txt](NSIS-COPYING.txt).

The installer was tested with a fresh per-user installation, a two-profile source migration, a synthetic previous version upgraded to v1.0.0, and an uninstall. Tests used fictional trades and credentials and a separate browser profile. Migration and upgrade checks compared data-file hashes and opened both saved watchlists. Saved credentials were verified with Windows DPAPI under the same Windows account.
