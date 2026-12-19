# Agent Context Hub v0.4

The central service for **Agent Companies on different computers**. A hub starts empty: there is no seeded company, brand, person, server or default network. Verified companies create private invite-only networks, exchange explicitly shared context and messages, and maintain their organization graph, Feishu identities, bots, electronic passports and notification delivery channels.

This repository is independent from the public `dsh-agent-company` plugin. The plugin only keeps its client-side connection to this hub. No production domain, address, token or Feishu secret belongs in this repository.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the core organization/identity model and boundaries.

## Core model

```text
Network (invite-only tenant)
  ├─ Organization = one Agent Company instance in this network
  │    ├─ Departments (parent/child tree)
  │    ├─ People = network humans with an organization membership:
  │    │     role, title, department, manager, active/suspended, preferred channels
  │    ├─ Feishu bots: provider/source/external app id/owner person/status
  │    └─ Electronic passports (badges): person, organization, join method, status
  ├─ People (network identities proven by Feishu OAuth; raw Feishu IDs stay server-side)
  ├─ Shared context items, links, messages
  └─ Approval/todo notifications with independent deliveries:
       dsh (read via overview), feishu (queued), passport (device pull + ACK)
```

The same person is matched by Feishu identity inside a network. A person can have a membership in each organization. An electronic passport joins by **Feishu authentication**, not by shared owner credentials: an organization admin creates a single-use enrollment code; the badge starts an enrollment flow; the employee verifies through Feishu OAuth; the hub resolves their person identity, adds/updates their organization membership, and binds the device to that person and organization.

## Docker / Dokploy

The repository contains a self-contained `Dockerfile` and `compose.yaml` with **no company domain, IP, token or Feishu secret**.

1. Create a Docker Compose application from this repository (`compose.yaml`, container port `8787`). Plain `docker compose up -d --build` works if an external `dokploy-network` exists; remove the external network if not using Dokploy.
2. Set in the deployment platform's secret manager, never Git: `GATEWAY_PUBLIC_URL` (public HTTPS origin), `FEISHU_APP_ID`, `FEISHU_APP_SECRET`; optional `NODE_IMAGE` build arg for a registry mirror. Persist volume `gateway-data` at `/data`. Route HTTPS to container port `8787`. Leave `FEISHU_OAUTH_SCOPE` empty by default: the OAuth user-info endpoint needs no additional scope. Only set it to an approved scope key (for example `offline_access`) when you intentionally need incremental access. Do not use `user_profile`; Feishu rejects it with error 20043.
3. Register `<GATEWAY_PUBLIC_URL>/auth/feishu/callback` in the Feishu self-built app's redirect URLs and publish the app/scopes.
4. Check `GET <GATEWAY_PUBLIC_URL>/v1/health`: expect `ok:true`, `version:"0.4.1"`, `auth.mode:"feishu-oauth"`.

The image runs non-root UID 65532, exposes only the internal port, has a `/v1/health` healthcheck and persists state in the named volume. The reference server is a single Node.js process with one JSON state file; use a proper database, rate limiting, audit, backup and a secret manager for public multi-tenant production.

## Local development only

```sh
node server.mjs --port 8787 --dev-auth --data /tmp/hub-dev.json
npm test
```

`--dev-auth` simulates Feishu identity for offline development and is clearly labelled **development-only / 非真实飞书** in the UI and health response. Never expose `--dev-auth` on a public interface. Plugin setup: enter `http://127.0.0.1:8787` in Agent Company → 统一上下文 → Context 网络, choose create or join, and complete the browser flow.

For real OAuth instead of `--dev-auth`, set the Feishu environment variables above and start without the flag. The OAuth code path is covered with a local fake token/userinfo server; an actual Feishu app credential test remains an operator check.

## API summary

### Networks, authentication and existing collaboration

| Method | Path | Caller | Purpose |
|---|---|---|---|
| GET | `/v1/health` | public | Service identity/version, auth mode, aggregate counts; no default network |
| POST | `/v1/auth/feishu/start` | public | `{agentId, companyName, action:"create", networkName}` or `{...action:"join", inviteCode}` → flow |
| GET | `/v1/auth/feishu/poll?flowId=` | public, unguessable flow | Pending/approved/expired; approved returns company bearer |
| POST | `/v1/auth/feishu/start` | public | `{action:"login", networkId?}` starts read-only member login (network auto-selected when only one exists) |
| GET | `/v1/auth/feishu/login/poll?flowId=` | public, unguessable flow | Approved returns a human read token, person and network |
| GET | `/v1/networks` | public | Network names/counts for login selection; never member names |
| GET/POST | `/auth/feishu/callback`, `/auth/dev/:flow[/approve]` | OAuth redirect / dev only | Identity proof and flow continuation |
| GET | `/v1/me`, `/v1/directory`, `/v1/overview` | company bearer | Own identity, network directory, own inbox snapshot |
| GET/POST | `/v1/context`, `/v1/links`, `/v1/messages` | company bearer | Explicitly shared items, relations, targeted/broadcast messages |
| POST | `/v1/networks/invites` | network admin bearer | Single-use network invitation shown once and stored hashed |

### Organization graph and ownership

| Method | Path | Caller | Purpose |
|---|---|---|---|
| GET | `/v1/organization[?organizationId=]` | network member | Organization, departments, people with memberships, bots, devices |
| GET | `/v1/organizations` | network member | Organization graph views for every organization in this network |
| PUT | `/v1/organization` | organization admin | Update own `name` / `about` |
| POST | `/v1/departments` | organization admin | `{name,parentId?}` → department |
| PATCH/DELETE | `/v1/departments/:id` | organization admin | Rename/move (cycle guarded) or delete empty department |
| PATCH | `/v1/people/:id` | organization admin | Set `title`, `departmentId`, `managerId`, `status`, `preferredChannels`, `name` |
| POST | `/v1/bots` | organization admin | `{name, provider:"feishu", source, externalAppId?, ownerPersonId}` |
| PATCH | `/v1/bots/:id` | organization admin | Reassign owner, change source/app id, name or active/disabled |

Allowed Feishu bot sources: `feishu-self-built-app`, `feishu-store-app`, `dsh-feishu-plugin`, `manual-import`. A bot's owner must be a person with a membership in that organization. Raw bot credentials are never accepted or stored; `externalAppId` is metadata only.

### Read-only Feishu member login

Any person who completes Feishu OAuth for a chosen network gets a human bearer with read scopes `context:read`, `directory:read`, `messages:read`. This is deliberately simplified for the current phase: every Feishu-authenticated reader in a network can see that network's organizations, departments, people/memberships, shared context items, links and directory; no per-organization or per-role read isolation is applied. It is still read-only: human tokens cannot write context/messages/invites, manage an organization, or issue pairing codes. Network choice is automatic for a single-network hub and explicit `networkId` is required once multiple networks exist.

### Electronic passports (Feishu onboarding)

| Method | Path | Caller | Purpose |
|---|---|---|---|
| POST | `/v1/passport/enrollment-codes` | organization admin | `{departmentId?,title?,expiresInSec?}` → one-time code bound to the organization, department/title |
| POST | `/v1/passport/enroll` | device, public with code | `{deviceId,name?,code}` → Feishu verification URL + flow |
| GET | `/v1/passport/enroll/poll?flowId=` | device flow | Approved → `deviceToken`, device, person with membership, network |
| GET | `/v1/passport/notifications` | device bearer | Notifications that include a `passport` delivery |
| POST | `/v1/passport/notifications/:id/ack` | device bearer | Idempotently ACK only the passport delivery |
| GET | `/v1/passport/devices` | company bearer | Devices paired/enrolled for the verified owner |
| POST | `/v1/passport/pairing-code`, `/v1/passport/pair` | legacy owner/device | Old non-Feishu pairing flow kept for compatibility; new badges use enrollment codes + Feishu |

### Notifications and channels

`POST /v1/notifications` accepts `{kind:"approval"|"todo", title, body?, refId?, dedupeKey?, toMemberId?, channels?}`. `channels` is a unique non-empty subset of `dsh`, `feishu`, `passport`; omitted uses the recipient's `preferredChannels`, otherwise `["dsh","passport"]`.

Each notification stores independent deliveries `{channel,status,queuedAt,deliveredAt,ackedAt}`:

- **dsh** — queued, then marked `delivered` when the company reads `/v1/overview` (the plugin's DSH inbox view).
- **passport** — queued for the person's enrolled badge; ACK marks that delivery delivered.
- **feishu** — queued only. A real Feishu bot sender/worker and credentials are **not implemented yet**; this field records the routing decision honestly rather than claiming a message was sent.

Notification-level `status` is `delivered` only when every delivery is terminal. Dedupe is still per recipient + `dedupeKey`.

## Security and persistence notes

- Company bearer tokens, device tokens, network invitation codes, enrollment codes, pairing codes and Feishu subject-match hashes are stored as SHA-256 hashes. OAuth access tokens are used once and never persisted.
- Real Feishu `open_id` / `union_id` mapping is additionally stored server-side for identity matching and future delivery, but is omitted from directory/member API responses. `identityLinked` is exposed instead.
- Human login tokens are read-only. The current phase intentionally applies no fine-grained read isolation inside a network; any Feishu-authenticated reader may view its organization graph and shared context. This is not suitable for confidential multi-tenant networks without adding read policies.
- Network isolation covers members, organization structure, bots, devices, invitations, context, links, messages, notifications and tokens. Cross-network IDs are not addressable.
- v0.2 state files migrate automatically to v0.3 (existing humans get memberships where an owner/company can be inferred; notifications get deliveries). Back up `state.json` before a version upgrade.
- This is a trusted-server prototype: data is not end-to-end encrypted, and JSON-file storage is single-process. For production use a database, backups, rate limits, audit logs, secret manager, token revocation/refresh and TLS-only ingress.

## Boundary / next steps

Core now implemented: network creation/invites, organization departments and people hierarchy, Feishu identity mapping, owned Feishu bot records, Feishu-authenticated passport enrollment, per-channel notification delivery state.

Later details: actual Feishu bot outbound sender, plugin UI for editing org/departments/bots/channel preferences, badge transport/UI consumption, DSH local notification UI beyond inbox counts, richer RBAC, revocation/rotation, database backing.
