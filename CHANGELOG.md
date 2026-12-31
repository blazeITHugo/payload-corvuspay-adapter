# Changelog

## 0.5.0 — Unreleased

Hosted RSD checkout now works with the stock ecommerce settlement contract. This release adds signed package routes, a priced transaction snapshot, cart-level locking, duplicate reporting, server reconciliation and stricter status and refund handling. It updates the XML parser to 5.x and adds PostgreSQL integration tests, CI and a tag-triggered release workflow.

### Migration from 0.4.0

1. Stop new payments, finish or manually reconcile every outstanding 0.4 charge and back up the database. Legacy rows lack the snapshot, stable cart number, store and mode. Old callback URLs and order numbers cannot be replayed against 0.5. Never infer paid items from a current cart.
2. Upgrade Node to 22.13 or newer, install matching Payload, ecommerce and db-postgres versions in `^3.90.0` plus `payload-payment-shared ^0.3.0`. Use PostgreSQL transactions, numeric IDs and stock inventory. Remove plugin patches that bypass finalization or inventory writes.
3. Generate, inspect and apply a Payload migration. Review the unique order number, new snapshot, cart number, store, test and mock flags and duplicate order field. Archive any old card detail fields you need before dropping columns. Convert historical major-unit transaction and order amounts separately, exactly once, after checking their units. New amounts and pricing callbacks use integer minor units. Refund arguments remain major units.
4. Configure RSD with two decimals, a public origin, merchant credentials and a client PFX. Set the sandbox or live flag explicitly. Separate authorization/capture is unsupported. Replace implicit mock credentials and environment-based mock activation with explicit mock configuration. The public mock detection helpers are legacy utilities.
5. Replace application-specific form and callback routes with the [package URLs](README.md#routes-and-settlement). Update merchant webhook settings. Use the returned redirect unchanged. The form now includes email and country, without additional address or name prefill. Browser returns omit order IDs and email. Use the stock confirmation route for an authorized buyer.
6. Move discounts and shipping into server hooks. Both default to zero. Custom fields on checkout requests no longer become order fields. Review the stock schema, collection slugs, ongoing reconciliation and duplicate refund handling.
7. Pass the original boolean test flag to every refund. Remove mock refund mode. Handle an absent approval ID, definite refusals, unsent requests and unknown outcomes separately.

The registry release depends on shared 0.3.0. Live gateway validation is outstanding.
