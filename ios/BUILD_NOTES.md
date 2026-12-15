# iPhone app build notes (2026-12-15)
- CI: .github/workflows/ios.yml on GitHub Actions. Runs the Swift protocol tests (Tests/main.swift; top-level code must live in main.swift) against the Python vectors, xcodegen, an unsigned iphoneos build, then the "latest" release with ApexLab.ipa.
- Runner: arm64 macOS (macos-latest/macos-15) was stuck at capacity and macos-14 is unsupported, so the default is macos-15-intel. A run takes ~20–30 min. The simulator smoke test runs after publishing, non-blocking.
- IPA verified: arm64, com.tjmcdaniel.apexlab, iOS 16+, bluetooth-central background mode, Bluetooth usage string, AppIcon, Web files.
- Engine (Strap.swift): restore id apexlab.central; remembers the strap and keeps a pending connect; flushes to disk (F_FULLFSYNC) BEFORE each ack; never acks a corrupt batch, failed write or dropped link; drains every 15 min (from HR notifications); 60 s silent-link watchdog; hard-blocks 0x19/0x1D.
- Phone data: Documents raw/*.jsonl, samples/*.csv, kv/*.json, visible in the Files app.
- native.js was tested in Chromium with a mocked bridge and 5 days of data: all screens OK, 0 errors.
- The strap holds ONE bond: turn the Mac collector off before pairing the phone.
