# Client agent protocol hand-off

This phase only reorganizes the client and connects it to `@cuekeeper/shared`.
The network agent is not implemented yet. The shared source of truth is
`shared/src/protocol.ts`; do not duplicate its types in `client/src`.

## Client responsibilities for the next phase

All requests use `Authorization: Bearer <token>` and the shared `paths` map.

| Purpose | Method / path | Contract |
| --- | --- | --- |
| First registration | `POST /api/v1/agent/enroll` | `EnrollRequest` → `EnrollResponse`; store the returned token once |
| State snapshot / reconnect | `POST /api/v1/agent/sync` | `AgentSyncRequest` → `AgentSyncResponse` including tasks, missing flow digests, settings and update |
| Live server events | `GET /api/v1/agent/stream` | SSE stream of `ServerEvent`; reconnect with a fresh `sync` snapshot |
| Report task progress | `POST /api/v1/agent/events` | Batch of `AgentEvent` with monotonic per-task `seq` |
| Fetch a missing workflow | `PUT /api/v1/agent/flows/{sha256}` | Upload the flow bytes for a digest returned in `AgentSyncResponse.missingFlows` |
| Update check | `GET /api/v1/agent/update` | `UpdateManifest`; artifact download uses the manifest URL / `paths.releaseArtifact` |

`AgentEvent` covers `task.started`, `task.progress`, `step.started`,
`step.output`, `flow.step`, `step.finished` and `task.finished`.
`ServerEvent` covers task assignment/updates/pause/resume/cancel, flow sync,
release availability and server notices.

## Boundaries

- Shell steps are present in the shared task contract (`ShellStepSpec`), but
  the client must still require local approval and the existing shell gates
  before execution.
- The agent must not invent retry semantics for permanently rejected events;
  the server ignores already accepted per-task `seq` values.
- This document is a hand-off checklist, not an implemented endpoint layer.
