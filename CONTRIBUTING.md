# Contributing

Blossom is a painting app that runs in the browser, with no account and no server. The goal is a
painting app that is good on its own, with optional help from a model.

## What fits

- Bug fixes, above all anything that loses paint, misses a stroke, or makes a saved painting open
  differently.
- Pen, touch, and browser problems. Say which device, browser, and version, because the automated
  tests run only in Chromium and cannot judge how a pen feels.
- PSD files that import or export wrongly. Attach the smallest file that shows it, if you can share
  it.
- Speed, as long as no pixel changes.
- Docs that are wrong or out of date.

Out of scope: accounts, servers, co-op, telemetry, and AI that Blossom hosts or pays for. For a new
feature or a change to how something looks, open an issue before writing it.

## Setup

You need Node.js 24 or newer and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/tyrannyme/blossom.git
cd blossom
pnpm install
pnpm dev
```

`pnpm dev` listens on your local network too, so you can try a change on a tablet or phone.

## Checks

CI runs these on every pull request:

```sh
pnpm format:check   # pnpm format fixes it
pnpm lint
pnpm typecheck
pnpm test           # unit tests
pnpm test:e2e       # browser tests, a few minutes
```

`pnpm check` runs all of them. The browser tests use your installed Google Chrome and its GPU. On a
machine without either, download a test browser once and render in software, as CI does:

```sh
pnpm exec playwright install --only-shell chromium
SOFTWARE_GL=1 pnpm test:e2e
```

On Windows, set the variable first with `$env:SOFTWARE_GL = "1"` in PowerShell.

`pnpm test:real` and `pnpm test:compare` send paid requests to OpenRouter with your own key. No
pull request needs them unless it changes the prompt or how a result is placed.

## Pull requests

- Keep each pull request to one change, with a test for it.
- Say how you checked it, and on what device if it touches input or drawing.
- Read the rules in [AGENTS.md](AGENTS.md) for the part you are changing. The ones that matter most:
  a faster path must paint exactly the same pixels, every edit must be logged so a timelapse can
  replay it, and files saved by older versions must still open.
- Include a screenshot for anything visible.

Report security issues through the [security policy](SECURITY.md), not a public issue.
