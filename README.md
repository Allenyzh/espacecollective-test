# Espace Collective Live Shopify Audit

This project runs a safe, read-only Playwright audit against the live Shopify site and generates a client-facing HTML report.

## Safety Policy

The audit is designed for production use:

- Only navigates pages with safe browser requests.
- Blocks all non-read request methods: `POST`, `PUT`, `PATCH`, and `DELETE`.
- Skips risky Shopify paths such as checkout, account, cart mutation, admin, and challenge pages.
- Does not log in, submit forms, add products to cart, change variants by click, or start checkout.
- Uses a small crawl limit by default to avoid load on the live site.

## Setup

```bash
pnpm install
pnpm run install:browsers
```

## Run

```bash
pnpm run audit
```

The report is generated at:

```text
reports/index.html
```

Open that file in a browser to review the dynamic HTML report. The raw JSON data is also written to:

```text
reports/results.json
```

## Configuration

Environment variables:

```bash
TARGET_URL="https://espacecollective.com/" pnpm run audit
MAX_PAGES=12 pnpm run audit
HEADLESS=false pnpm run audit
TIMEOUT_MS=60000 pnpm run audit
WAIT_BETWEEN_PAGES_MS=1000 pnpm run audit
```

Defaults:

- `TARGET_URL`: `https://espacecollective.com/`
- `MAX_PAGES`: `8`
- `TIMEOUT_MS`: `45000`
- `WAIT_BETWEEN_PAGES_MS`: `750`
- `HEADLESS`: `true`

## What It Checks

- HTTP status and page availability.
- Page title, meta description, canonical URL, language, and H1 structure.
- Console errors, runtime exceptions, and failed network requests.
- Basic image alt coverage.
- Basic form accessibility coverage.
- Shopify/product/collection signals without interacting with commerce actions.
- Lightweight performance timings and page weight.
- Screenshots for client review.
