# Local verification and release order

Use Node 24, pnpm 11.18, OpenSSL and an isolated PostgreSQL 17 database. The fixture generates a short-lived self-signed PFX and intercepts fetch in-process. It imports the built package and exercises Payload's REST handlers, including the signed form, browser return, status checks, stock confirmation, duplicate handling, deleted carts, server reconciliation, the final check at the age limit, manual review, variants and rollback. Two tests settle more payments at once than the default pool has connections. The pool has a connection timeout, so a hang fails the run. Deliberate invalid requests and injected write failures generate error logs.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm exec tsc --noEmit --target es2022 --module esnext --moduleResolution bundler --strict --skipLibCheck docs/payload.config.ts e2e/stock.test.ts
export CORVUSPAY_E2E_PORT=55432
docker run --rm -d --name corvuspay-stock-e2e \
  -p "127.0.0.1:$CORVUSPAY_E2E_PORT:5432" \
  -e POSTGRES_PASSWORD=fixture -e POSTGRES_DB=corvuspay_e2e postgres:17
docker exec corvuspay-stock-e2e pg_isready -U postgres -d corvuspay_e2e
# Wait until PostgreSQL accepts connections.
pnpm test:e2e
docker stop corvuspay-stock-e2e
npm pack --dry-run
```

Choose a free loopback port. Schema synchronization changes the disposable database. CI runs Node 22 and 24 against Payload, db-postgres and plugin-ecommerce 3.97.0 only. The release workflow uses Node 24. The 3.90.0 peer minimum is outside the CI matrix. The simulation does not establish gateway compatibility. Complete the [merchant checks](../README.md#not-verified-against-the-live-gateway) in an isolated sandbox.

Publish shared 0.3.0 first. The adapter lockfile uses the integrity of its locally built pnpm archive. Before publication, reviewers can use a temporary pnpm override pointing at that tarball in a disposable copy. Keep local overrides out of the committed lockfile. Once shared is on the registry, verify its integrity and repeat the frozen install in a clean environment. Review any integrity changes. Configure npm publishing credentials and provenance permissions before using the release workflow. The release tag must match the package version.
