---
    description: Rules and conventions for writing Sequelize database migrations
    applyTo: 'migrations/**'
---
# Database Migration Conventions

## File naming
- Format: `YYYYMMDDHHmmss-kebab-case-description.js`
- Start description with action verb: `create-`, `add-`, `remove-`, `rename-`, `populate-`, `replace-`

## Structure
- Use `async/await` with `module.exports = { up: async (queryInterface, Sequelize) => { ... }, down: async (queryInterface, Sequelize) => { ... } }`
- Do NOT use promise chains or `.then()` syntax
- Always include `'use strict'` at the top

## Down method
- Every migration MUST implement `down()` that fully reverses `up()`
- For irreversible migrations, `down()` MUST throw: `throw new Error('Migration is irreversible: <reason>')`
- Multi-step reversals MUST be in reverse order (up: A→B→C, down: C→B→A)

## Naming conventions
- Table names: PascalCase plural (`Photos`, `AbuseReports`, `ChatUsers`)
- Column names: camelCase (`commentsCount`, `photoUuid`, `watchedAt`)
- Timestamps: `createdAt` and `updatedAt` with `allowNull: false`, `type: Sequelize.DATE`
- Index names: `idx_<TableName>_<columnName>`
- Constraint names: `pk_`, `fk_`, or `uq_` prefix + `<TableName>_<description>`
- Foreign key columns: `<entity>Uuid` (e.g., `photoUuid`, `chatUuid`)

## Documented exceptions
Deliberate departures already accepted in this repo — do NOT "correct" these back to the defaults above
without re-reading the ticket that recorded them:
- `DeviceAttestations` (migration `20261206120001-create-device-attestations.js`): `uuid` is TEXT, not
  `Sequelize.UUID`, because the device uuid is an opaque client-generated id that earns no trust. The
  natural key is `deviceUUIDHash` (SHA-256 hex of the client-minted per-device deviceUUID —
  `uq_DeviceAttestations_deviceUUIDHash`) — there is no surrogate UUID PK; uuid and platform are
  stored attributes updated on re-attestation, with a non-unique `idx_DeviceAttestations_uuid_platform`
  index serving the record-time cap query. `attestedAt` is `Sequelize.BIGINT` epoch milliseconds, not
  `DATE`, so record age compares as plain integers.
- `DeviceJoinGrants` (migration `20261210120000-create-device-join-grants.js`): no surrogate UUID PK and
  `uuid` is TEXT — the same reasoning as `DeviceAttestations`. The binding is `(uuid, deviceUUIDHash)`
  (`deviceUUIDHash` = SHA-256 hex of the client-minted per-device deviceUUID) with a NON-unique
  `idx_DeviceJoinGrants_uuid_deviceUUIDHash` index: re-registers may stack grants and the joining gate
  reads any live one. `expiresAt` is `Sequelize.BIGINT` epoch milliseconds so the grant TTL compares as
  plain integers; `createdAt`/`updatedAt` follow the `DATE` convention. Single-use —
  `recordDeviceAttestation` deletes a pair's grants after a successful record.
- `AttestationChallenges` (migration `20261206120002-create-attestation-challenges.js`): the PK is the
  single-use `nonce` (TEXT — a 43-char base64url string), not a UUID. `uuid` is TEXT for the same reason
  as above. `createdAt`/`expiresAt`/`consumedAt` are `Sequelize.BIGINT` epoch milliseconds so the nonce
  TTL compares as plain integers. No `updatedAt`: a row is inserted once, then either consumed or pruned.
- Table names DO follow the convention (PascalCase plural). Keep new columns camelCase quoted.

## Primary keys
- New tables MUST use UUID: `{ type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true }`
- Do NOT change existing integer PKs unless that is the migration's explicit purpose

## API usage
- Prefer `queryInterface` methods (`createTable`, `addColumn`, `removeColumn`, `changeColumn`, `renameColumn`, `addIndex`, `removeIndex`, `addConstraint`, `removeConstraint`)
- Use raw SQL (`queryInterface.sequelize.query()`) only for: PostGIS GiST indexes, full-text search indexes, complex UPDATE statements, PostgreSQL extension management

## PostGIS
- Location columns: `type: Sequelize.GEOMETRY('POINT')` with explicit `allowNull`

## Logging
- Multi-step migrations MUST log progress with `console.log`
- Use emoji indicators: `🔄` start, `📝` step, `✅` complete, `✗` error
- Single-operation migrations: logging is optional

## Error handling
- Schema-only migrations: let errors propagate (no try/catch around DDL)
- Data migrations processing multiple records: wrap per-record operations in try/catch, log errors, continue with remaining records

## Separation of concerns
- Split schema changes and data transformations into separate migration files with sequential timestamps
- Schema migrations precede data migrations
- Example sequence: `add-columns` → `populate-columns` → `finalize-schema`

## Transactions
- Do NOT use explicit `queryInterface.sequelize.transaction()` — Sequelize CLI wraps each migration automatically
