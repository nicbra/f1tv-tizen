# F1 TV for Samsung TVs — UI Style Guide

This guide defines the visual language, interaction model, and technical guardrails for `app/`. Its aesthetic blends **Formula 1 broadcast clarity** with **NRK TV's calm Nordic TV ergonomics** — clean solid surfaces, cleanly framed artwork, crisp rounded-stroke iconography, fast responsive motion, and zero "Netflix fade-to-black" drama or AI-generated visual clichés — while remaining fast and compatible down to **Tizen 5.0 (Chromium 63)**.

---

## 1. Core Principles

- **Nordic / NRK TV calm over Netflix theatricality:** Prefer clean solid deep slate-blue surfaces and **cleanly framed rounded 16:9 artwork** over dramatic full-bleed photos melted into heavy dark gradients. The picture should look crisp and intact, not buried under a dark curtain.
- **Broadcast clarity at 3 metres:** Every screen is read on a 1920×1080 TV canvas from across the living room with a 5-way D-pad remote. Favour clear hierarchy, generous breathing room, and instant focus legibility.
- **Signal over decoration:** Colour earns its place. F1 Red (`#e10600`) and team colours carry meaning (live status, playback progress, primary CTA, team identity) — never use them as decorative filler.
- **Zero "vibe-coded" tells:**
  - **No left vertical accent stripes** on focused rows or cards.
  - **No heavy Netflix "gradient to dark" hero curtains** or crimson-tinted gradient banners.
  - **No neon glows, purple/cyan gradients, or gratuitous glassmorphism.**
  - **No emoji or platform-dependent Unicode glyphs** (`◀️`, `↩️`) for remote keys — use custom rounded-stroke inline SVGs.
  - **Direct, plain copy:** Clear labels (`Lights Out`, `Starts only`, `Jump`), never marketing buzzwords.

---

## 2. Colour Tokens & Surface Hierarchy

Use calm, solid NRK-style midnight slate-blue surfaces with clean flat-to-subtle elevation — matching the clarity of NRK TV's dark player and menus.

![Colour tokens on the base canvas](style/tokens.svg)

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#0c1220` | Base canvas across all non-video screens |
| `--surface` | `#151f33` | Resting cards, rows, stat tiles, preview panels, thumbnails |
| `--surface-a` | `rgba(18, 27, 45, 0.90)` | Rows and controls over video or artwork |
| `--surface-hi` | `#21304d` | Focused rows, menu items and panel items; active pills |
| `--focus-muted` | `rgba(255, 255, 255, 0.78)` | Secondary metadata inside focused rows |
| `--line` | `rgba(185, 208, 245, 0.11)` | Hairline borders and structural dividers |
| `--text` | `#ffffff` | Primary headlines and resting row labels |
| `--muted` | `#98a8c4` | Secondary metadata, timestamps, descriptions |
| `--grey` | `#63728c` | Tertiary / disabled / fallback team bar |
| `--red` | `#e10600` | **Signal only:** live dots (every `LIVE` pill is a dark outline pill with a red dot: lists, Home tiles, Home hero), the player's progress bar, primary CTA focus, header live dot |
| `--overlay` | `rgba(12, 18, 32, 0.94)` | Player overlays, watch options drawer, seek bubble, toasts |

### Semantic Broadcast Colours (Timing & Flags)

![Timing and flag colours](style/broadcast.svg)

- **Overall fastest / purple sector:** `#b65cff`
- **Personal best / green / positions gained:** `#3ccf6e`
- **Yellow flag / normal sector:** `#f5d200`
- **Safety Car / VSC / P1 gold:** `#ff9d00` (flags) · `#f5c542` (P1 podium)
- **Red flag / positions lost:** `#e10600` / `#ff5a4f`
- **P2 / P3 podium accents:** `#cfd5e0` (silver) · `#d68b52` (bronze)

### Restraint Rules
- **Header red dots mean LIVE only.** Account uses a neutral monogram circle (`attr(data-initial)`), never a red dot.
- **No full-width solid red focus bars** and **no left red focus stripes**.

---

## 3. Focus & Selection Language (NRK-Inspired)

Focus must snap to the eye instantaneously from 3 metres away without harsh red glare or decorative side stripes.

- **List rows, feed rows, and watch options rows (`.focused`):**
  - **Dark slate lift plus a crisp white frame:** `background: var(--surface-hi); color: var(--text); border: 2px solid #ffffff;`. Resting rows carry a `2px solid transparent` border (panel rows also the same margin and padding), so focus never shifts a row. No left stripe, no solid white slab, no shadow (a blurred shadow costs the TV's GPU a repaint on every move). Secondary text (`.when`, `small`, `.feed-type`) turns `--focus-muted`.
  - Team colour bars (`row-colour`) and racing numbers (`.feed-num`) keep their real team colour on the dark slate; a setting that is on (`.badge.on`) is a cool-white outline pill.
  - **Status pills** (`.badge.status`: Schedule and the weekend list): transparent, `2px` muted outline (`rgba(152, 168, 196, 0.38)`, `--muted` for `This weekend` and `LIVE`), white text, white outline in a focused row, one width for every row (`min-width: 170px`, set by `This weekend`). `LIVE` keeps red only in its pulsing dot. Past weekends and broadcasts get no pill (no `Replay(s)`): the dimmed row says it.
  - **Countdowns:** `In 45 min` under an hour, `In 1 hour` / `In 14 hours` (whole hours, rounded down) up to two days, then `In 3 days`.
  - **Live progress:** a live broadcast's row (and its side card) carries a `6px` `--muted` bar (`9px` in the focused row) along its foot, from the scheduled start to the scheduled end; it follows the clock every 30 s.
- **Media tiles (`.tile.focused .tile-img`):** Crisp `3px solid #ffffff` perimeter ring and `transform: scale(1.035)` (`transition: transform 0.08s ease-out`), no blurred shadow. Focused tile title brightens to `#ffffff` (`font-weight: 600`).
- **Top navigation items (`.nav-item`):**
  - **Flat underline tabs, no pill bubbles:** transparent, `border-bottom: 3px solid transparent`, `border-radius: 0`, `color: var(--muted)`.
  - **Active section:** white text with a `3px` F1-red underline (`border-bottom-color: var(--red)`).
  - **Focused in top bar:** white text, `rgba(255, 255, 255, 0.08)` fill, `5px 5px 0 0` corners and a white underline.
  - **Geometry:** `inline-flex`, `height: 52px`, `padding: 0 18px`, `margin-right: 10px`, `line-height: 1`, text centred with `align-items: center` (also the account monogram and the live dot). No block padding or `vertical-align` for centring.
- **Dialog / action buttons (`.btn.focused`):** Crisp `--red` (`#e10600`) pill with `#ffffff` text and border (or inverted white for secondary actions), `scale(1.04)`, no glow or shadow.

---

## 4. Typography & Brand Lockup

### Font Stack
- **Headlines, top navigation, feed names & racing numbers, Watch Options titles, broadcast callouts, timing tower & multiview data:** `'F1 Display', 'Titillium Web', sans-serif` (`app/css/display.css`, scaled slightly smaller in compact bars/rows since `F1 Display` runs wider)
- **UI body, descriptions, full driver/team names, metadata, dates & buttons:** `'Titillium Web', 'SamsungOne', Arial, sans-serif`
- **Subtitles (NRK TV style, always distinct from UI):** `'Noto Sans Subtitle', Arial, sans-serif`

### Brand Lockup (`.brand`)
- Pair the F1 emblem (`img/logo.png`) with **`TV` in `F1 Display` Bold (`font-weight: 700`)**, `letter-spacing: -0.5px`, `margin-left: 10px`, optically aligned with the logo baseline to match the official F1 TV app wordmark.

### 10-Foot Scale (1920×1080)
- **Screen / Hero title:** `42–52px` Bold (`F1 Display`)
- **Rail / Section title:** `26–28px` Bold (`F1 Display`)
- **Primary row label:** `26–28px` SemiBold (`600`)
- **Body / Setting label:** `22–26px` Regular/SemiBold
- **Metadata / Subtitles / Badges:** `18–20px` (never below `16px` for readable labels)
- **Numbers & clocks:** Always `font-variant-numeric: tabular-nums`.

---

## 5. Rounded SVG Iconography

Never rely on raw `"BACK"` text or Unicode arrows (`◀`, `▶`, `▲`, `▼`, `↩`) that render inconsistently or turn into colour emojis across TVs.

- Use **inline SVGs** styled with `stroke="currentColor"`, `fill="none"`, `stroke-width="2.2"`, **`stroke-linecap="round"`**, and **`stroke-linejoin="round"`** so every arrow and icon has friendly, slightly rounded Nordic corners matching NRK TV's player style:
  - **Return icon:** Samsung Smart Remote curved U-turn arrow (replaces `"BACK"` in hints).
  - **Directional arrows:** Rounded-corner chevron/arrow strokes for Up/Down and Left/Right hints.
- Remote hints are unboxed: `.kbd` has no border or fill. Text keys (`OK`) are bold uppercase text; icons are `18px × 18px` rounded strokes right beside their label.

---

## 6. Geometry, Framing & Scroll Edges

- **Unified radii:**
  - `6px` — Media tiles, hero and preview frames, side cards, dialogs, timing tower, chart readout, up next card, toasts, seek bubble, stat tiles, multiview and settings previews.
  - `5px` — List rows, feed rows, panel rows, multiview layout thumbnails.
  - `50%` — Portraits and avatars.
  - `999px` — Buttons, status badges (`LIVE`, `Replay`, written in sentence case, never forced to capitals), setting value chips, seek track.
- **Cleanly framed artwork (no muddy fade-to-black):**
  - **Home hero:** Half-width stage on solid `--bg`, behind the rails (`.browse-hero`: `top: 110px`, `height: 540px`, `z-index: 0`). Words on the left half (`left: 80px`, `width: 820px`); the artwork on the right half (`960 × 540`, 16:9, `6px 0 0 6px`), with only a restrained `160px` left and `180px` bottom feather into `--bg` (no full-width dark curtain). `.rails` (`z-index: 2`, transparent, `top: 410px` with the hero) pass in front of the lower ~240px of the picture; `.rail-title` has a soft text shadow to stay sharp there. Respects Spoiler-free blur inside the frame.
    - **Artwork:** when the same video sits in two rails with different pictures (a session card and a clean `landscape_hero_web` photo), the tile gets `heroImage` and the hero shows the clean one; spoiler-free mode still applies to it.
    - **Subtitle:** meeting · kind, plus F1's length (`uiDuration`) when the line doesn't have it yet.
    - **Description (`.browse-hero-desc`):** F1's `longDescription` (else `shortDescription`), `21px`, `rgba(255, 255, 255, 0.76)`, two lines at most (`-webkit-line-clamp: 2`, `max-height: 56px`). Left out when it only repeats the title. **Spoiler-free mode hides it** wherever the artwork is blurred (replays, highlights), since words can give the result away; live, upcoming and page tiles keep it.
    - Title at most `100px` (two lines), so meta, title, subtitle and description fit the left half.
  - **Schedule:** Clean 2-column split — scrollable season round list on the left (~56%), and a **framed dynamic Grand Prix preview card** on the right (~40%) showing that round's `pictureUrl` artwork, circuit/country, dates, and status badge.
  - **Race weekend:** the same split; the card shows the **highlighted broadcast**, not the weekend: its artwork, the round,  the session's name, weekend · circuit, `Sun 29 Nov, 13:00–14:10 · 1 h 10 min`, track length (F1 sessions) and race laps (the F1 race only), F1's description when it isn't the title, and the status pill (live: time left and the progress bar). Rows without a broadcast (All videos) show the weekend's card.
  - **Card foot** (`.side-foot`): the status pill and time left on the left, the **series logos** on the right in the same row, so they never cover the words. A broadcast shows its own series; a weekend every series racing there (F1, then F2/F3/F1A/PSC as known from F1 TV's search). Logos are bundled in `img/logo.png` and `img/series/` (F2/F3 lettering white; PSC the Porsche Supercup's own); a series without one gets F1's short name in a neutral `--surface-hi` pill. List rows carry no logos.
  - **Steady cards:** weekend and broadcast cards keep `min-height: 700px` (foot at the bottom), so the card doesn't jump while scrolling.
  - **Player title:** a weekend broadcast is titled with its series, `FORMULA 2 – Feature Race` (left out when the title already starts with it, as `F2 Post-Qualifying Press Conference`).
  - **Not on air yet:** a broadcast opened before F1 puts it on air shows its artwork across the whole screen (the one place artwork isn't framed; still no curtain) with a solid `--overlay` card lower left: round, name, weekend · circuit, time and length, and a large clock (`34:12` in the last hour, else `In 14 hours`, then `Starting soon`). It opens by itself once F1 has it on air.
  - **Feeds Picker:** Clean 2-column layout — feed list on the left, framed session artwork + metadata card on the right (or clean restrained tone over solid `--bg`), never muddy text over bright cars.
- **No mid-line clipping:** Vertically scrolling lists (`.list-body`, `.feeds-wrap`, `.panel-wrap`, `.rails`) keep clean top/bottom fade edges (`::before` when scrolled, `::after` at bottom) using solid `--bg` fades so rows never slice mid-character.

---

## 7. Motion & Remote Responsiveness

Motion must feel **snappy and immediate** on a TV remote.

- **List & rail scrolling:** `85ms cubic-bezier(0.2, 0, 0, 1)` on `.rails-inner`, `.rail-track`, `.list-inner`, `.feeds-list` and `.panel-list`, each on its own GPU layer (`will-change: transform`, moved with `translate3d(...)` from the js).
- **Focus snaps at once:** no `background`, `border-color` or `box-shadow` transitions on `.list-row`, `.feed`, `.panel-row`, `.nav-item`, `.btn` or `.tile-img` (Tizen repaints those frame by frame). Only scale animates (tiles, buttons: `80ms ease-out`).
- **Held keys:** while an arrow repeats (the TV's key repeat, or presses under `140ms` apart) the body has `.fast-scroll`, which turns the lists' slide off so they follow at once; it goes `160ms` after the last press. In watch options, a held `▲`/`▼` steps two feeds per repeat after five repeats (single presses always one).
- **No layout reads per key:** lists read their rows' offsets and viewport height once after they are drawn and shown, not after every focus change.
- **Dynamic preview image swap (Home / Schedule):** `140ms ease-out` opacity fade with a `120ms` focus debounce before fetching a new image URL.
- **GPU-only properties:** Animate only `transform` and `opacity`. Never animate layout geometry, colours or shadows.

---

## 8. Persistent Top Navigation (Highlight-to-Switch)

- Top-level sections (`Home`, `Schedule`, `Standings`, `Archive`, `Shows`, `Documentaries`, `My List`, `Account`) share **one persistent `.topbar`** at the top of the screen.
- **Highlight-to-switch:** When focus is in `.topbar`, pressing `◀` / `▶` highlights the next tab and switches to it automatically after a **220ms debounce** (so rapid presses, ~150–200ms apart on a remote, skip intermediate tabs without firing wasted network calls). Focus stays in the top bar while gliding left/right, and a tab that finishes loading after you glided past it never pulls the focus back to itself.
- **Long `OK` (0.6 s) on a video** (a page's tile, a weekend's broadcast) opens a small menu: `Add to My List` / `Remove from My List` (as F1 TV says it stands), `Cancel`. A short `OK` acts as always. Only on remotes that report key releases (else `OK` acts at once).
- Pressing **`▼`** (or **`OK`**) drops focus straight into the active tab's content (at once, without waiting for the debounce). Pressing **`▲`** from the top content row returns focus to the top bar.
- **Return (`BACK`) on a menu page** (Home, Schedule, Standings, Archive, Shows, the account): from the page's content it moves the focus up to that tab in the top bar; from the top bar it goes back to the tab you came from (or Home), and on Home it exits.
- Drill-down screens (Race Weekend, Driver Profile, Team, Championship Battle chart, Feeds Picker, Player, Version, sub-pages of Archive/Shows) hide `.topbar`, show a clean screen header, and Return steps back to the exact focused item at once.

---

## 9. Screen Patterns & Live-Preview Settings

- **Settings / Account (2-Column Split with Live Preview):**
  - Left (~56%): settings & account rows.
  - Right (~40%): a **live interactive preview card** illustrating whichever setting currently has focus:
    - **Spoiler-free mode:** Mini replay tile toggling sharp vs. blurred artwork.
    - **Timeline markers** (sub-setting directly under Spoiler-free): Mini NRK-style seek bar toggling **`All events`** (Lights Out + SC + Red Flag) / **`Starts only`** (Lights Out & Q1–Q3, zero race spoilers) / **`Off`** — so viewers can hide seek-bar spoilers without blurring the main menu.
    - **Live timing overlay:** Mini timing tower toggling on/off.
    - **4K HDR:** Clean format capability card (4K 50 Hz HLG vs. SDR).
- **Standings:** Clean solid card for `Championship battle` (no crimson gradient wash), proportional bottom points bar + gap to P1 (`−98`), 3-letter driver monogram rings when headshots aren't loaded, and quick access to Drivers & Constructors.
- **Driver Profile:** Portrait (or 3-letter monogram ring), bold italic `F1 Display` number, all 8 season stat tiles on **one balanced horizontal row** (zero label truncation), points-per-round chart, gold/silver/bronze podium rows, and pressing `OK` on a race row jumps to that Grand Prix weekend when available.

---

## 10. Player, Seeker & Timing HUD (NRK Player Inspired)

- **Restrained, clean player chrome:** Instead of heavy black Netflix curtains swallowing half the screen, use crisp subtle dark gradients only near the top/bottom edges (`rgba(12, 18, 32, 0.72)` top, `rgba(12, 18, 32, 0.86)` bottom) with clean, rounded NRK-style controls and generous legibility.
- **Seeker track:** `8px` pill bar (`border-radius: 999px`) with buffer bar, F1 Red played fill, crisp white playhead dot, shaded jump preview span, and optional **timeline event markers** (white vertical tick for Lights Out / Q1–Q3, amber bands for SC/VSC, red bands for Red Flags — controlled by `Settings.get('timelineMarkers')`).
- **Clamped seek preview card:** Always clamped inside `.osd-track` so it never collides with the timing tower or screen edges. Shows the jump time (no difference to the current time), lap/session info (flag-coloured for Yellow / SC / VSC / Red), and wall-clock time (`18:02:35`).
- **Live, beside the seek bar:** white `Live` with a flat red dot (no glow); behind live a quiet slate `Watch live` button.
- **Paused clarity:** When paused and the OSD hides, show a quiet rounded `PAUSED` status pill (with current lap or elapsed time) so a paused video never looks stalled.
- **Timing tower:** Rounded `6px` panel, crisp hairline dividers, aligned with F1's broadcast tower, highlighting the currently-watched driver when on an onboard feed.
- **Watch options drawer:** Clean solid `--overlay` drawer with a subtle `1px` left edge (no red vertical stripe), dark-lift white-frame focus rows, rounded pill setting chips, `Feeds` / `Onboards` separation, bottom scroll fade, and rounded-SVG keycap hints.

---

## 11. Tizen 5.0+ (Chromium 63+) Technical Guardrails

1. **Banned CSS features:** No flexbox `gap` (Chrome 84+), `backdrop-filter`, `inset`, `aspect-ratio`, `min()`/`max()`/`clamp()`, `:is()`/`:where()`, `color-mix()`, 8-digit hex `#rrggbbaa`, or `@layer`.
2. **AVPlay video plane:** Keep `body.avplay, body.avplay #screen-player { background: transparent; }` intact.
3. **JavaScript syntax:** Strict ES5 / Chromium 63 safe (`var`, `function`, no `?.`, no `??`, no `Object.fromEntries`, no `Array.prototype.at`).
4. **Test invariants:**
   - Every class used in `app/index.html` (except `hidden`, `small`, `muted`) must have a matching rule in `app/css/style.css`.
   - Keep `.tower {`, `.brand-logo {`, and `.subtitle {` in `app/css/style.css`.
   - Preserve exact DOM contracts tested in `tests/ui.test.js`, `tests/app-playback.test.js`, and `tests/app-flow.test.js`.
   - Run `node --test tests/` and verify 0 failures before finishing.
