'use strict'

// Short-lived join grants: when registerSecret matches an existing identity (a join, not a
// fresh registration) and a well-formed deviceUUID is supplied, one row vouches that device
// for that uuid so its ordinary silent null-credential launch attestation can pass the
// joining gate (case 2 of assertAttestationJoiningAllowed) until it records — after which
// recordDeviceAttestation deletes the pair's grants (single-use). Expiry is a hard bound:
// an unused grant dies after DEVICE_JOIN_GRANT_TTL_MS (24 h) and the gate reverts to
// demanding the registered credentials. Expired rows may linger until a natural sweep —
// there is no TTL sweeper job in this change.
//
// Recorded departure from .github/instructions/db-migrations.instructions.md (see its
// "Documented exceptions" section): no surrogate UUID PK and `uuid` is TEXT — the same
// reasoning as DeviceAttestations (an opaque client-generated id that earns no trust). The
// binding is (uuid, deviceUUIDHash) with a NON-unique index: re-registers may stack grants
// and the gate reads any live one. `expiresAt` is BIGINT epoch milliseconds so the TTL
// compares as plain integers, like AttestationChallenges. Nothing in the table is a secret:
// the raw deviceUUID is never stored — only its SHA-256 hex.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating DeviceJoinGrants table')

    await queryInterface.createTable('DeviceJoinGrants', {
      // Lower-cased identity uuid the device is joining.
      uuid: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      // SHA-256 hex of the presenting deviceUUID — same _hash as everywhere else.
      deviceUUIDHash: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      // Epoch milliseconds; the gate requires expiresAt > now.
      expiresAt: {
        type: Sequelize.BIGINT,
        allowNull: false
      },
      createdAt: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
      },
      updatedAt: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal('CURRENT_TIMESTAMP')
      }
    })

    // Serves the gate's live-grant lookup and record-time consume; non-unique on
    // purpose — stacked grants for one pair are harmless, any live one suffices.
    await queryInterface.addIndex('DeviceJoinGrants', ['uuid', 'deviceUUIDHash'], {
      name: 'idx_DeviceJoinGrants_uuid_deviceUUIDHash'
    })

    console.log('✅ DeviceJoinGrants table created')
  },

  down: async (queryInterface) => {
    console.log('🔄 Dropping DeviceJoinGrants table')
    await queryInterface.dropTable('DeviceJoinGrants')
    console.log('✅ DeviceJoinGrants table dropped')
  }
}