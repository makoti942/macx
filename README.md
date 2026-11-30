# Accumulator Options Trading App

A self-hosted accumulator options trading app built on the Deriv WebSocket API. Your stake grows at a chosen growth rate for every tick the spot price stays within the barrier range.

## Auto trading (Run button)

The workstation header has a **RUN AUTO** button (enabled once you are logged in to Deriv and the WebSocket is live). Pressing it starts an agent-controlled state machine; it does **not** change the chart or panel layout.

- **Shared blackboard:** five deterministic specialists (spike, indicators, tick statistics, barriers, entry/exit) analyse the same live snapshot. If you assign models in **Models**, each assigned provider model is queried in turn and sees earlier agents' findings; the Master model then sees all local and model findings. Every report is parsed into a validated `{action, confidence, growthRate, reason}` finding. Peer reports are evidence, not commands.
- **Stable signals:** the weighted consensus must hold the same action for **at least 5 seconds** before it is released to execution. A confirmed signal is then locked briefly so an order can settle; a stale signal is dropped after every order. This prevents a `BUY` from flipping to `WAIT` one second later.
- **Buy → wait → sell → wait:** with no open contract, a confirmed `BUY` opens one. While a contract is open, the run waits for a confirmed `CLOSE` (barrier risk, outlier, or model-driven exit consensus), sells, waits for the position to disappear, then waits for a new `BUY`. Sells wait for Deriv's `is_valid_to_sell` flag instead of burning rejected orders.
- **Automatic volatility / growth rate:** current realized volatility is compared with a rolling session baseline and combined with agent/model rate suggestions. The chosen growth rate is applied from live Deriv contract options and keeps updating during a run when a better choice appears (5-second minimum between changes).
- **Recovery:** a single broker rejection does not end the run. Failures back off (5s, 10s, 15s, 20s) and the signal is rebuilt; the run stops only after five rejected orders, a lost connection/session, or the trade cap.
- **Stake and trade cap** are set once in the Models/Settings dialog; after that the only manual control is RUN/STOP. **STOP** leaves any open contract untouched.

Automation places real orders with real funds — test with a demo account first. Keep the tab open while it runs. Open the header chevron at any time — including during a run — to watch the live agent bus, votes, confidence and stability bar without resizing the chart.

## Prerequisites

- Node.js 18.18 or later.

## Step 1: Register Your App ID

1. Log in to your Deriv account and go to the [API Token page](https://app.deriv.com/account/api-token) to create a token with the required scopes.
2. Navigate to [App Registration](https://developers.deriv.com/dashboard/) and register a new application.
3. Set the **Redirect URI** to the URL where you will host this app (e.g. `http://localhost:3000` for local development).
4. Copy the **App ID** shown after registration — you will need it in the next step.

## Step 2: Configure `.env.production`

Copy `.env.example` to `.env.production` and fill in your values:

```bash
cp .env.example .env.production
```

Edit `.env.production`:

```env
NEXT_PUBLIC_DERIV_APP_ID=your_app_id_here
# NEXT_PUBLIC_DERIV_REDIRECT_URI=https://your-app.example.com/path/  # optional
NEXT_PUBLIC_DERIV_APP_NAME=your_app_name_here
NEXT_PUBLIC_DERIV_SHOW_APP_NAME=true
NEXT_PUBLIC_DERIV_REFERRAL_LINK=your_referral_link_here
NEXT_PUBLIC_DERIV_OAUTH_SCOPES=trade,account_manage
NEXT_PUBLIC_DERIV_ENV=production
```

| Variable | Description |
|---|---|
| `NEXT_PUBLIC_DERIV_APP_ID` | Your Deriv app ID from the App Registration dashboard |
| `NEXT_PUBLIC_DERIV_REDIRECT_URI` | **Optional.** OAuth redirect URI. When unset, login returns to the URL the app is opened on, so that URL must be registered as a redirect URI in your Deriv app. Set it only to pin a fixed redirect (for example, a URL with a path); it must then exactly match a registered URI. |
| `NEXT_PUBLIC_DERIV_APP_NAME` | In-app display name (header, tab title, favicon). Set in App Builder Customise. OAuth/consent registration name is configured separately and is not this env var. |
| `NEXT_PUBLIC_DERIV_SHOW_APP_NAME` | `true` (default) shows the name next to the logo on desktop; `false` hides it (logo only). Tab title / favicon still use `NEXT_PUBLIC_DERIV_APP_NAME`. |
| `NEXT_PUBLIC_DERIV_REFERRAL_LINK` | Affiliate referral link shown to unauthenticated users (optional) |
| `NEXT_PUBLIC_DERIV_OAUTH_SCOPES` | Comma-separated OAuth scopes (e.g. `trade,account_manage`) |
| `NEXT_PUBLIC_DERIV_ENV` | `production` to connect to the live Deriv endpoint; `preview` for staging |

For local development, copy `.env.production` to `.env.local` — Next.js will load `.env.local` automatically and it takes precedence over `.env.production`.

## Step 3: Local Development

```bash
npm install
npm run dev
```

The app is available at `http://localhost:3000`.

## Step 4: Build for Production

```bash
npm run build
```

Run the production app on a Node.js host that supports Next.js route handlers (`npm run start` after the build). The live Groq/Gemini proxy is the server API route `/api/agent-analysis`, so a static-only host cannot run provider analysis. Do not replace the proxy with browser-side API-key calls; use a server-capable Next.js deployment or an equivalent protected backend.
