# Stripe

## Connection

Users connect Stripe by pasting a read-only **restricted key** (`stripe_manual`,
stored in `connections_stripe_manual`). This needs no Stripe account of ours.

Data is pulled with that key: a backfill on connect, a top-up when a dashboard
opens, and a nightly reconcile.

## Connect with Stripe (archived December 2026)

One-click OAuth ("Stripe Connect") needs a Stripe account of our own, so it was
removed: the OAuth start/callback routes, the reconnect flow and the
`POST /webhooks/stripe` endpoint.

The last version with it is tagged **`archive/stripe-connect`** in both repos
(backend commit `fe24d32`, also part of `main`'s history). To read or restore:

```bash
git show archive/stripe-connect:src/stripe/connection/oauth.ts
git checkout archive/stripe-connect -- src/stripe/connection src/stripe/webhook
```

Then re-add the two modules in `stripe.module.ts` and `webhooks.module.ts`, the
route in `webhooks.controller.ts`, the OAuth queries in
`connections.repository.ts`, and set `STRIPE_CLIENT_ID`, `STRIPE_SECRET_KEY` and
`STRIPE_WEBHOOK_SECRET`.

Connections made that way (type `stripe`, table `connections_stripe`) were kept:
their data is still read with the stored token for as long as Stripe accepts it.
They can't be reconnected — the user adds Stripe again with a key.

## Views

| View type | Strategy | Data source | Returns |
|-----------|----------|-------------|---------|
| `stripe_revenue_today` | Live | Stripe Charges API | Sum of succeeded charges since midnight UTC (cents) |
| `stripe_gross_today` | Live | Stripe Charges API | Hourly chart of charges for today |
| `stripe_gross_week` | Live | Stripe Charges API | Daily chart from Monday to today |

## Directory structure

```
stripe/
  views/
    views.module.ts
    views.controller.ts        ← GET /stripe/views/live-value, GET /stripe/views/chart-data
    views.service.ts           ← StripeViewsService
    stripe-api.client.ts       ← StripeApiClient, sumCharges(), fetchChargesSince()
    stripe-api.helpers.ts      ← getApiKey(), ChartPoint
    live/
      revenue-today.ts         ← computeRevenueToday()
      gross-today.ts           ← computeGrossToday()
      gross-week.ts            ← computeGrossWeek()
```
