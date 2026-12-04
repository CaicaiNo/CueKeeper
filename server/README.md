# Server

CueKeeper central server. See [docs/server/README.md](../docs/server/README.md) for the full description, [docs/server/agent-protocol.md](../docs/server/agent-protocol.md) for the wire protocol, and [docs/server/operations.md](../docs/server/operations.md) for deployment.

```sh
# from the repository root
npx tsc -p tsconfig.server.json
node server/dist/server/src/cli.js serve --config server.json --data server-data

# tests
cd server && node --test test/*.test.mjs
```

The admin console is served at `/admin/`. The old report-upload API remains at `/api/v1/projects/...`.

Layout:

```text
server/src/        config, store, HTTP API, SSE hub, tasks, flows, releases, CLI
server/web/        dependency-free admin console
server/test/       node:test coverage for orchestration and report upload
shared/src/        contracts, flow/report validation, wire protocol
```
