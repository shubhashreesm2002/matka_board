# matka-client

A Node.js scraper for the public result pages of sattamatkajodi.com. The site has no API, so this reads the server-rendered HTML. See [sattamatkajodi-analysis.md](sattamatkajodi-analysis.md) for how the site is built.

Requires Node 18+ (uses built-in `fetch`). One dependency: `cheerio`.

```powershell
npm install
npm test
```

## Web app: Matka Board

```powershell
npm run serve
```

Then open http://localhost:5173. Options: `node server.js --port 8080 --interval 60 --data data`.

**Hosting it online:** see [DEPLOY.md](DEPLOY.md). It covers Docker + Caddy, pm2/systemd + nginx, and Render/Railway; the environment variables; and `/healthz` monitoring. On Vercel it runs in a lighter serverless mode with no admin panel (see "Option D").

- **Live board.**
  - Every market appears as a card showing the open panna, jodi and close panna.
  - Each card has a status: Upcoming, Live (open declared), Awaiting (open is due), or Declared.
  - Cards show countdowns to open or close, with a progress bar while a market is live.
  - Status follows the source's data, not its listed times (the source often publishes hours before them):
    - **Live**: open declared and waiting for close, or listed in the source's own LIVE UPDATE box
    - **Declared**: full result out today
    - **Upcoming / Awaiting**: nothing out today yet, before / after the listed open time
    - The **Upcoming** tab lists every market that isn't live by its *next* open, later today or tomorrow, soonest first, with today's result alongside. Late at night that's tomorrow's whole schedule.
    - **No result**: nothing out today and the listed close was over an hour ago (holiday or idle market)
  - A result the source is still showing from an earlier day is recognised from the stored history and shown as "Prev", not as today's. Some markets sit idle for weeks while the source keeps showing their last result.
- **Live updates.**
  - The server checks the site every 60 s and saves new results into the stored charts.
  - It pushes changes to the browser over Server-Sent Events, so cards flash and a toast pops up when a result is declared.
- **Up next.** The next four opens or closes, with countdowns.
- **Live update strip.** A mirror of the source's LIVE UPDATE box.
- **Refresh button** (bottom right). Hover shows when the data was last updated; click to check the source now. Clicks within 15 s of the last check (from anyone) reuse it, so visitors can't flood the source.
- **Matka Play** (bottom left, WhatsApp logo). Opens a WhatsApp chat with +91 99722 70373 (`https://wa.me/919972270373`): the app on phones, WhatsApp Web on computers. Change the number in `public/index.html`. The rules guide is under ☰ → How to play.
- **Menu** (☰, top left). A slide-in drawer with Home, Privacy Policy (`#/privacy`) and Contact Us (`#/contact`). It closes with Esc, a tap outside, or a link. The contact email, phone and message are set in /admin → Site content.
- **Markets.** Only the markets in `src/markets.js` are shown, with the names and timings set there; every other market on the source is ignored, including for charts. The home screen's timings table lists all of them. A market the source doesn't carry is listed with its timings but has no results.
- **Live markets:** the home screen lists only markets that are live right now, as rows like the source site: a **Jodi** button, the name, result and times, and a **Panel** button. The two buttons open that chart directly (`#/m/<market>/jodi`, `#/m/<market>/panel`). There is a name search. When none are live it says which market opens next. Starred markets are saved in the browser and pinned first.
- **Market page.** It has two tabs:
  - **Panel chart:** weekly rows with the full open panna, jodi and close panna for each day. Today is highlighted, red jodis and holidays are marked, there's a year filter, and you can load more weeks.
  - **Jodi chart:** a compact grid of all history.
- **Number frequency** (bottom of the home screen). Pick a game and Open or Close to see how often each digit 0–9 came up as that ank over the last year, as a percentage bar chart. The choice is remembered in the browser, and the chart updates when that market gets a new result. These are historical counts only, not predictions.
- Charts load from `data/charts/` (run `node bin/matka.js sync` first for instant pages). A market without a stored chart is fetched the first time you open it. Charts older than 24 h are refreshed in the background.

### Admin panel

Open http://localhost:5173/admin.

- **First run:** the server generates a password and saves it to `data/ADMIN_INITIAL_PASSWORD.txt` (the console tells you). Sign in with it, then change it under **Security**; the file is deleted when you do.
  - To choose the first password yourself, set the `ADMIN_PASSWORD` environment variable (at least 10 characters) before the first start.
- **Forgot the password?** Run `node bin/admin-password.js`, then restart the server.

The panel has five tabs:

| Tab | What you can do |
|---|---|
| Markets | Show or hide markets, turn "featured" on or off (or follow the source), reorder them with the arrows, and re-download one market's history. Today's result is shown read-only. |
| Site content | Site title, headline, footer, and an announcement banner (info, warning or success style) with a live preview. |
| Updates | How often the source is checked (30–3600 s). |
| Activity | Recent result changes from the source, and an admin log of every sign-in and change (`data/admin-audit.jsonl`). |
| Security | Change the password. This signs out every session. |

The status strip shows whether the source is reachable, the time until the next check, and how many people have the board open. It also has a **Check source now** button.

All changes go live immediately, including on pages people already have open. **Result numbers can't be edited.** They always come from the source, and the settings file has no field for them.

Security:
- Only a scrypt hash of the password is stored (`data/admin.json`).
- Sessions use an HttpOnly, SameSite=Strict cookie and last 12 h.
- 5 wrong passwords lock that IP out for 10 min.
- Write requests must be JSON from the same origin.
- The server listens on `127.0.0.1` only. Use `--host 0.0.0.0` to expose it on your network, but put HTTPS in front before you do.

API (used by the UI):

| Route | Returns |
|---|---|
| `GET /api/results` | today's results, with `carried`, `previous` and `hasChart` added for each market |
| `GET /api/markets/:slug/chart[?refresh=1]` | stored panel chart |
| `GET /api/markets/:slug/stats?days=90\|365\|1825\|all` | frequency stats |
| `GET /api/events` | SSE stream: a `results` event with `changes` after each poll |

## CLI

```powershell
node bin/matka.js results                    # today's results, all 51 markets
node bin/matka.js results --json --save      # JSON to stdout + data/results/<day>.json
node bin/matka.js markets                    # slugs and chart URLs
node bin/matka.js chart kalyan --last 10     # dated history from the panel chart
node bin/matka.js chart "main bazar" --jodi  # undated weekly jodi grid
node bin/matka.js sync                       # all panel charts -> data/charts/<slug>.json
node bin/matka.js sync --only kalyan,milan-day --max-age 0
node bin/matka.js watch --interval 60 --merge
```

- **Market names** can be a slug, a full name, or a unique part of one. `milan` is ambiguous (mini-milan, milan-day, milan-night) and returns an error listing the matches.
- **`watch`**:
  - prints every result change and appends it to `data/history.jsonl`
  - with `--merge`, also writes the new result into the stored charts, so you don't have to re-download the large chart pages
- **Global options:**
  - `--data DIR`
  - `--delay MS`: minimum gap between requests, default 2000
  - `--user-agent UA`
  - `--verbose`

## Library

```js
import { MatkaClient } from './src/client.js';
const client = new MatkaClient({ minIntervalMs: 2000 });
const { markets } = await client.getResults();
const history = await client.getPanelChart('kalyan');
```

## Data model

Each result is parsed into:

```json
{ "raw": "368-78-288", "status": "closed", "openPanna": "368", "openAnk": 7,
  "closeAnk": 8, "closePanna": "288", "jodi": "78", "valid": true }
```

- **`status`**:
  - `pending`: nothing declared yet
  - `open`: only the open is declared, e.g. `150-6`
  - `closed`: the full result is out
- **`valid`** checks that each ank equals the sum of its panna's digits mod 10. It's `null` when there is nothing to check. The site's own charts contain a few `false` rows, which are data-entry errors on the site.
- **Panel-chart days** have the fields `date`, `day`, `holiday`, `special` and `result`.
  - `special` marks the jodis the site colours red: both digits equal, or digits 5 apart.

## Quirks handled

- **Featured markets** use a `.result-gold` class instead of `.result-row`.
- **Chart URLs** can't be built from market names (`/record/` prefix or not, `panel` vs `penal`). They are always read from the home page's links.
- **KARODPATI**'s panel link points at `amar-jyoti-penal-chart.php`. The data there is still KARODPATI's.
- **Week labels in the charts contain typos**: wrong years, Sunday starts, duplicated weeks, single dates, end before start. The parser:
  - trusts a label when it starts on a Monday, ends 4–6 days later, and moves forward in time
  - otherwise tries year fixes and the end date
  - as a last resort uses the previous week + 7 days
  - marks corrected days with `dateFixed: true` and keeps the original label in `sourceRange`
- **Night markets close after midnight.** The "market day" runs in India time, and anything before 03:00 IST belongs to the previous day.
- **Carried-over results.** The home page keeps showing a market's previous result until a new one is out, sometimes for weeks when a market is idle. A result counts as carried over if it matches one of the last three real results stored for that market (or is an open-only snapshot of one). Those are never saved as today's, and a row an older build saved that way is removed on the next merge.

## Being polite

- Requests go out one at a time, at least 2 s apart, and are retried with backoff on 429 and 5xx errors.
- `watch` won't poll more often than every 30 s. The site's Cloudflare cache only refreshes every few seconds anyway.
- `sync` skips charts downloaded in the last 24 h.
