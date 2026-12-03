# Third-party dependencies

The MIT license in this repository applies to the project’s own work. npm and Cargo
dependencies are fetched separately and retain their upstream licenses. Exact versions
are pinned in `package-lock.json` and `src-tauri/Cargo.lock`. This source repository does
not vendor dependency source or distribute compiled dependencies, installers, or music.

Some dependencies are under the [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/),
including [Symphonia](https://github.com/pdeljanov/Symphonia) and its codec/format crates.
Before distributing a bundled app, check the full dependency set for the target platform,
include the applicable copyright and license notices, and tell recipients how to obtain
the corresponding source for the MPL-covered components. Use the exact locked versions
as the starting point for that check. This note is not a binary distribution notice.
