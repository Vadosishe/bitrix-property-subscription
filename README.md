# Bitrix24 Field-Level Webhook Engine

A multi-tenant Bitrix24 CRM integration service built with **Fastify**, **Redis**, and **PostgreSQL / SQLite**. It turns raw, noisy Bitrix24 entity update events into clean, debounced, field-level change webhooks (`oldValue → newValue`) with human-readable enumeration labels.

## Problem & Solution

Native Bitrix24 CRM webhooks (`ONCRMLEADUPDATE`, `ONCRMDEALUPDATE`, `ONCRMCONTACTUPDATE`, `ONCRMCOMPANYUPDATE`, `ONCRMDYNAMICITEMUPDATE`) only report *which* entity changed—not *which fields* changed or their previous values—and often fire bursty duplicate events during rapid edits.

This service solves both problems:

- **OAuth 2.0 Portal Onboarding:** Handles `/install` iframe installation, stores per-portal credentials, and automatically refreshes expired access tokens (supporting `.ru`/`.by` and `.tech` OAuth endpoints).
- **5-Second Redis Debounce Queue:** Uses a Redis Sorted Set (`debounce_queue`) with `activeRunId` tracking so rapid sequential updates to the same CRM record coalesce into a single worker execution.
- **Field-Level Diff Engine:** Compares current CRM fields against an entity state-hash snapshot (`oldValue` vs `newValue`), resolving dropdown/enumeration IDs into display labels (`oldValueText`, `newValueText`) via DB cache.
- **Loop Prevention & Rate-Limit Resilience:** Persists updated state hashes back to the CRM item without triggering infinite feedback loops, and retries `QUERY_LIMIT_EXCEEDED` errors with backoff.
- **Per-Portal Subscriptions UI:** Embedded admin interface (`public/`) to subscribe specific CRM entities (Leads, Deals, Contacts, Companies, and Smart Process Automation / SPA entities) and individual fields to target webhook URLs.

## Architecture

```mermaid
flowchart LR
    B24[Bitrix24 CRM Events] -->|POST /webhook/bitrix| API[Fastify Server]
    API -->|ZADD +5s activeRunId| Redis[(Redis Debounce Queue)]
    Redis -->|Poll ready tasks| Worker[Background Worker]
    Worker -->|Fetch item & labels| B24API[Bitrix24 REST API]
    Worker -->|Read/Save subscriptions & cache| DB[(PostgreSQL / SQLite)]
    Worker -->|Group diffs by target URL| Target[Target Webhook Consumer]
```

## Tech Stack

- **Runtime & HTTP:** Node.js, Fastify (`@fastify/cors`, `@fastify/formbody`, `@fastify/static`)
- **Queue & Rate Limiting:** Redis (`ioredis`)
- **Database:** PostgreSQL (`pg`) or SQLite
- **HTTP Client:** Axios with automatic Bitrix24 token refresh & retry handling

## Quick Start

1. **Clone and install dependencies:**
   ```bash
   git clone https://github.com/Vadosishe/bitrix-property-subscription.git
   cd bitrix-property-subscription
   npm install
   ```

2. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Set `REDIS_URL`, `DB_TYPE` (`sqlite` or `postgres`), `DATABASE_URL`, and your Bitrix24 app credentials (`BITRIX_CLIENT_ID`, `BITRIX_CLIENT_SECRET`).

3. **Start the server and background worker:**
   ```bash
   npm start
   ```

## Sample Outbound Webhook Payload

When subscribed fields change on a monitored entity, the worker groups all modified fields per destination URL and dispatches a structured `POST` request:

```json
{
  "portal": "example.bitrix24.com",
  "entityType": "DEAL",
  "entityTypeId": 2,
  "entityId": 1042,
  "changes": [
    {
      "field": "STAGE_ID",
      "fieldLabel": "Deal Stage",
      "oldValue": "NEW",
      "oldValueText": "New",
      "newValue": "PREPAYMENT_INVOICE",
      "newValueText": "Invoice"
    }
  ],
  "timestamp": "2026-04-01T12:00:00.000Z"
}
```

## License

[MIT](LICENSE)
