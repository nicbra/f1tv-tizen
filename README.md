# F1 TV for Samsung TVs

[![Tests](https://github.com/nicbra/f1tv-tizen/actions/workflows/test.yml/badge.svg)](https://github.com/nicbra/f1tv-tizen/actions/workflows/test.yml)
[![Latest release](https://img.shields.io/github/v/release/nicbra/f1tv-tizen)](https://github.com/nicbra/f1tv-tizen/releases/latest)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Watch F1 TV on Samsung Smart TVs that have no F1 TV app in their store: 4K HDR live sessions and
replays, multiview, every onboard camera, and a timing tower that stays in sync with the picture.

[What you get](#what-you-get) · [Install](#install) · [Questions](#questions) · [How it works](#how-it-works) · [Building it yourself](#building-it-yourself)

![The Singapore Grand Prix with the timing tower, seeking to lap 22](docs/screenshots/player.jpg)

You need your own F1 TV subscription and, for the five-minute install, a computer on the same
network as the TV. Unofficial and not affiliated with Formula 1, F1 TV or Formula One Licensing
BV. I have shamelessly added the F1 logo in the app.

## What you get

- **4K HDR and 5.1 surround:** Up to 4K 50 Hz in HDR (HLG) for live sessions and replays on TVs
  that support it, plus Dolby Digital 5.1 audio where your subscription includes it. A short HDR
  failure is retried before falling back to SDR, and 4K HDR can be switched off in Settings.
- **Multiview - including 2018–2024 replays:** Up to four feeds at once, in sync, in one 4K HDR
  picture alongside live timing and sector times. Experimental H.264 multiview also brings multi-feed
  layouts to 2018–2024 replays, something the official apps don't offer
  (expect occasional quality quirks on those older streams).
  Multifeed normaly requires F1TV Premium to play multiple stream concurrently.
- **All feeds, commentary and subtitles:** Main broadcast, F1 Live, every driver's onboard camera,
  tracker and data channel. Switching feeds keeps you at the exact same moment of the session.
  Commentary in all available languages, or track sound only, plus F1's subtitles during live sessions and replays.
- **Synced timing tower:** Positions, gaps, lap times, tyres, pit stops and track status locked to
  the video. Gaps are shown to three decimals, a precision F1 TV dropped from their own broadcast
  graphic in 2026.
  In multiview, the live timing also show sector times for each driver.
- **Smart seeking with race markers:** Scrubbing previews the lap number, jump distance and time of
  day before you commit. Optional seek-bar markers show Lights Out, qualifying parts, safety cars,
  VSCs and red flags directly on the timeline.
- **Spoiler-free controls:** Blur replay and highlight artwork (and hide their descriptions) in
  browse menus, and independently choose whether seek-bar markers show all events, session starts
  only, or nothing at all.
- **Schedule, standings and driver stats:** Your local time zone for every session, show and F1
  Academy race; drivers' and constructors' standings; a page per driver with season stats and
  results; and a round-by-round championship battle chart.
- **Full F1 TV catalog & resume:** Home, Archive, Shows, Documentaries and My List, with playback
  resume synced with F1 TV on your other devices.
- **Phone sign-in:** Scan a QR code or confirm a short code on your phone. No passwords are typed
  or stored on the TV, and the TV renews its session on its own.

![Multiview: the main broadcast and three onboards, with the timing data below](docs/screenshots/multiview.jpg)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/home.jpg" alt="Home screen"><br>This weekend's sessions first on the home screen</td>
    <td width="50%"><img src="docs/screenshots/weekend.jpg" alt="A race weekend's broadcasts"><br>Every broadcast of a race weekend, in your time zone</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/panel.jpg" alt="Watch options"><br>Watch options: timing view, commentary, subtitles and feeds</td>
    <td><img src="docs/screenshots/schedule.png" alt="Season calendar"><br>The season calendar</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/standings.png" alt="Standings"><br>Drivers' and constructors' standings</td>
    <td><img src="docs/screenshots/driver.png" alt="Driver page"><br>Season stats, points per round and every result</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/battle.png" alt="Championship battle chart"><br>How the championship built up, round by round</td>
    <td></td>
  </tr>
</table>

## Install

### Alternative 1: Install-script
**1. Put the TV in Developer Mode** (once):

1. Find your computer's IP address. The installer in step 2 can help with that.
2. On the TV, open **Apps** and press `1` `2` `3` `4` `5` on the remote (or the on-screen keypad).
3. Switch **Developer mode** to **On**, enter your computer's IP address as **Host PC IP**, and
   press OK.
4. Restart the TV: hold the remote's power button until the TV turns off and on again.

**2. Run the installer** on the computer:

- **Linux or Mac:** open Terminal and paste:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/nicbra/f1tv-tizen/HEAD/scripts/install.sh | bash
  ```

- **Windows:** open PowerShell (Start menu → type `PowerShell`) and paste:

  ```powershell
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; irm https://raw.githubusercontent.com/nicbra/f1tv-tizen/HEAD/scripts/install.ps1 | iex
  ```

The installer finds your TV, downloads Samsung's `sdb` tool and the latest app release, verifies
their checksums, then installs and launches the app. Downloads are cached in
`%LOCALAPPDATA%\f1tv-tizen` on Windows or `~/.cache/f1tv-tizen` on Mac/Linux; nothing else on
your computer is changed.

### Alternative 2: Apps2Samsung

F1TV-tizen is available in the [Apps2Samsung](https://apps2samsung.com) community catalog.
You do mostly the same as in alternative 1: putting the TV in developer mode,
but instead of running the install-script, you install Apps2Samsung on your phone or PC and sideload the app from there.

### Updating

The app updates itself: it checks quietly in the background, downloads compatible updates and
applies them when nothing is playing. The TV stays signed in. Updates that change TV-side
permissions still need a reinstall, and the app tells you when that happens.

You can also check manually under your name → About → Version vx.x.x → **Check for updates now**, even if automatic
checks are off.

### If something goes wrong

- **TV not found or connection refused:** check Developer Mode, the Host PC IP, and that you
  restarted the TV after changing them. To specify the TV's address directly, use
  `… | bash -s -- 192.168.1.50` on Mac/Linux, or download `install.ps1` and run
  `powershell -ExecutionPolicy Bypass -File install.ps1 -Tv 192.168.1.50`.
- **Samsung certificate required (`[118, -12]`):** some TVs need a certificate made for that
  specific TV. Follow [Building it yourself](#building-it-yourself) using Tizen Studio's Samsung
  Certificate Extension.
- **Apple Silicon Mac:** Samsung's `sdb` needs Rosetta. The installer prints the command if it's
  missing.
- **Expired app:** Developer Mode apps can expire. Reinstall with `-s -- --force` after `bash`
  (Mac/Linux), or run the downloaded `install.ps1` with `-Force` (Windows).

## Signing in

Open the app, scan the QR code (or go to `f1tv.formula1.com/tv`) and confirm the code. If F1's
login page shows `NoSuchKey`, your browser language has no F1 login page; use
`https://account.formula1.com/#/en/login?redirect=https%3A%2F%2Ff1tv.formula1.com%2Ftv` instead.

The TV appears as an Android tablet in your F1 account's device list because the app uses that
device profile. Removing it signs the TV out.

## Questions

### Is it safe?

The app never sees your F1 password: you sign in on F1's own website, on your phone. Your F1 TV
login is only sent to formula1.com. All the source code is in this repository,
GitHub Actions builds the release packages from it, and the installer checks them
against their SHA-256 sums.

### Does it send anything about me?

The app asks you once whether to send diagnostics to help improve playback across TV models, and
you can turn that off at any time. Diagnostics are linked to an ID derived from your TV and sent
only to a server in the EU/EEA. See [app/PRIVACY.md](app/PRIVACY.md) for the exact details.

### Does it get around F1 TV's DRM?

No. The TV's own Widevine DRM decrypts the video with a license from F1 TV, the same way the
official apps do; this app does not break or bypass any DRM. You need your own subscription.

### Which TVs does it work on?

It's developed and tested on a 2021 Samsung QE55Q77A (Tizen 6.0) and written to work down to
Tizen 5.0 (Chromium 63+). Other Samsung TVs with Developer Mode should work too. Some newer models
only accept apps signed with a certificate made for that TV; see
[If something goes wrong](#if-something-goes-wrong).

### Why do I need a computer?

Samsung TVs only install apps from Samsung's store, except in Developer Mode, where a computer
on the same network installs them.
Alternatively you only need your phone if you install via [alternative 2](#alternative-2-apps2Samsung).

## How it works

The app is plain ES5 JavaScript and CSS compatible with Chromium 63+ (Tizen 5.0 and newer), with no
build step or framework. Source files live in `app/`:

- **API & auth:** `js/api.js` handles F1 TV requests; `js/auth.js` handles device pairing and
  automatic token renewal.
- **Adaptive playback:** `js/player.js` uses **Shaka Player** for Chromecast `cenc` streams (live
  and replays), clear HDR and unencrypted multi-feed replays, and **AVPlay** for encrypted HDR,
  `cbcs` fallback and single-feed videos (with native `cenc` as another fallback). `js/ways.js`
  lists the playback paths; `js/caps.js` learns what works on this TV per firmware and probes
  browser Widevine after startup. When a start or stream fails, `js/failure.js` classifies the
  error and the app retries the next path at the same timestamp (`Caps.report()` in DevTools shows
  the recorded evidence).
- **Synced timing & markers:** `js/timing.js` and `js/timing-worker.js` align timing data and
  seek-bar race markers to the video's UTC timestamps, using F1's timing archive for replays and
  SignalR for live sessions.
- **Local stream helper:** `service/service.js` runs on the TV to fix an incorrect `senc` sample
  count in live audio segments that AVPlay rejects, handle manifest time-shifting, and stitch
  multiview streams. Video comes straight from F1's CDN; decryption stays with Widevine.
- **Multiview (2025+ HEVC):** `service/stitch-hevc.js` combines the feeds' HEVC tiles side by side
  into one picture played by AVPlay or Shaka (`js/layouts.js` defines the layouts).
- **Multiview (2018–2024 H.264):** H.264 has no tiles, so the main feed plays on AVPlay while
  `service/stitchx/` interleaves the small feeds into one stream (each frame tagged in an extra
  coded row). `js/mvsoft.js` decodes that stream in software in step with the main feed, and
  `js/mvsoft-worker.js` draws each feed into a WebGL canvas while preserving source colour metadata.

## Building it yourself

1. Put the TV in Developer Mode as described under [Install](#install).
2. Install the Tizen Studio CLI (`web-cli` installer from download.tizen.org) to `~/tizen-studio`.
3. Run `scripts/deploy.sh cert` to create a signing certificate. If your TV requires a Samsung
   certificate, create one in Tizen Studio's Certificate Manager with the Samsung Certificate
   Extension and save it as profile `f1tv`.
4. `TV_IP=<tv address> scripts/deploy.sh` builds, installs and launches the app.


## Credits

- [Shaka Player](https://github.com/shaka-project/shaka-player) (Apache-2.0) and
  [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), bundled in `app/vendor/`.
- F1 TV API request shapes from [eXhumer/f1tv-api](https://github.com/eXhumer/f1tv-api) and
  [npanu420/F1OpenViewer](https://github.com/npanu420/F1OpenViewer).
- Background-service architecture inspired by [TizenBrew](https://github.com/reisxd/TizenBrew).
- Standings and results from [jolpica-f1](https://github.com/jolpica/jolpica-f1) (Ergast-compatible API);
  headshots and team colours from F1's timing data.
- [Titillium Web](https://fonts.google.com/specimen/Titillium+Web) by the Accademia di Belle Arti di Urbino,
  under the SIL Open Font License 1.1 (`app/fonts/OFL.txt`).
- [Noto Sans](https://fonts.google.com/noto/specimen/Noto+Sans) for subtitles, under the SIL Open Font
  License 1.1 (`app/fonts/NotoSans-OFL.txt`).
- Formula 1 display fonts (`app/fonts/Formula1-*.woff2`) from formula1.com, owned by Formula 1.

## License

The app's own code is under the [MIT license](LICENSE). The bundled libraries and the Titillium
Web and Noto Sans fonts keep their own licenses (see above). The Formula 1 fonts and logo belong to
Formula 1 and are not covered by it.
