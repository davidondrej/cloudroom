# Isolated Stripe Test subscription rehearsal

Run `cargo test --locked --test stripe_events` in `core/`. The integration test
starts a loopback Axum endpoint, generates a signing key in memory and stores
the disposable ledger in a private temporary directory. It uses no merchant
access and exposes no route in the public web process.

The fixture follows Stripe's [raw payload signature guidance](https://docs.stripe.com/webhooks/signature)
and [event delivery guidance](https://docs.stripe.com/webhooks#event-ordering).
It treats an event as a reason to retrieve the current subscription. Arrival order
and Checkout returns do not establish payment. The retrieval function is a
synthetic snapshot source. Under the exclusive lock it provides the current
subscription, its linked invoice, complete invoice line and payment evidence,
an expanded PaymentIntent, and complete linked balance transactions separately.
The fixture validates the trusted workspace/customer/subscription binding and a
single monthly INR price and its current invoiced item and period. It never
reads collection evidence from webhook event metadata.

Stripe's [event types](https://docs.stripe.com/api/events/types) distinguish
an invoice marked paid outside Stripe from a successful payment attempt. The
[Invoice Payment object](https://docs.stripe.com/api/invoice-payment/object)
links the amount assigned to a specific invoice; the
[PaymentIntent object](https://docs.stripe.com/api/payment_intents/object)
reports received funds. The test requires both linked Test records and a
succeeded intent; a paid status alone is insufficient.

Zero due never activates a first subscription. A fully credit-covered renewal
of the same previously collected plan can retain access only after the paid
period and with linked, Test
[customer balance transactions](https://docs.stripe.com/api/customer_balance_transactions/object)
whose applied amount minus reversals covers the invoice. The durable ledger
keeps the earlier collected period with the same customer, subscription and
price. No credit-only upgrade or manual/out-of-band payment is accepted.

These are deliberately narrow synthetic fixed-price, full-month cases. The
fixture supports a single full collection or full balance-credit renewal, not
prorated invoices, tax, discounts, partial/split or mixed-credit payments,
refunds, disputes or paid invoices with a different item or period. Those
cases require approved policy and real Test evidence before a production
adapter can grant them. Fetch all evidence under the dedicated Test seller's
credentials only after approval; never use this fixture as a production
billing implementation.

## Acceptance matrix

The loopback test starts with Max on the shop workspace. Every row must leave
that entitlement unchanged. A subscription event carries misleading workspace
metadata to exercise the server-owned binding.

| Delivery | HTTP | Studio after reconciliation |
| --- | --- | --- |
| Paid event while subscription lookup fails | 503 | None |
| Same delivery once the lookup recovers | 200 | Smart |
| Change to Pro | 200 | Pro |
| Payment failure, now past due | 200 | None |
| Late paid event while still past due | 200 | None |
| Payment recovery | 200 | Pro |
| Unrecognized price | 200 | None |
| Active with an open invoice | 200 | None |
| Paid period ended | 200 | None |
| Renewal (current synthetic full payment) | 200 | Pro |
| Cancellation | 200 | None |
| Late creation after cancellation | 200 | None |
| Replay of the original paid delivery | 204 | None |
| Checkout completion alone | 204 | None |

The ledger commits the entitlement and event ID in the same file replacement
under an exclusive lock. Five concurrent copies must produce one commit. A new
reader must recognize a duplicate without a second lookup. Other tests reject
tampered bodies, unsupported or stale signatures, future timestamps, foreign
signing keys, live events, other accounts and crossed customer or subscription IDs.

Two additional direct-ledger tests exercise initial zero-due and credit-only
without paid history; denial of manual, out-of-band, missing, partial, processing,
unexpanded or live collection evidence; mismatched invoice, customer,
subscription, currency, price, period or catalog amount; and incomplete lists.
Each invalid paid-looking snapshot must remove an existing fixture grant.
Subsequent fully credited renewal is tested with same-period, incomplete,
missing, wrong-invoice/customer/amount, duplicate, reversed, wrong-reason,
out-of-band and upgrade evidence, followed by a valid credit-covered recovery.
The final duplicate delivery reopens the same ledger without another lookup.

These checks exercise a conservative test policy at delivery time. They do not
provide a production service, ongoing expiration enforcement, durable customer
bindings, live eligibility or real Stripe Test delivery. Production still needs
an authenticated owner workflow, secret rotation, a bounded durable event store,
periodic reconciliation, an agreed grace policy and verified provider events.
