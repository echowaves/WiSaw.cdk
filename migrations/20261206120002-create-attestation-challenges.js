'use strict'

// Single-use challenges for launch device attestation. getAttestationChallenge inserts a row;
// recordDeviceAttestation consumes it with its own atomic UPDATE ... WHERE consumedAt IS NULL
// (a separate statement from the DeviceAttestations upsert that follows) — the atomicity of that
// UPDATE is what makes a replayed attestation lose its nonce race, even concurrently. Rows older
// than the nonce TTL are never consumable: consumeChallenge's atomic UPDATE has no expiry
// predicate, so an expired row may be marked consumed and only then rejected by the post-UPDATE
// expiry check (harmless — its nonce was unredeemable either way). getAttestationChallenge prunes
// them opportunistically on each issuance (pruneExpiredAttestationChallenges in _attestation.ts) —
// there is no separate cleanup lambda. `deviceIdStringHash` (SHA-256 hex of the presenting
// device's deviceIdString) binds redemption to the same device that fetched the challenge —
// a caller who intercepted a nonce but is not its device consumes nothing.
//
// Recorded departure from .github/instructions/db-migrations.instructions.md (see its
// "Documented exceptions" section): `uuid` is TEXT rather than Sequelize.UUID — an opaque
// client-generated device id. `createdAt`/`expiresAt` are epoch milliseconds BIGINT
// because nonce TTL is compared as plain integers. The table name follows the convention.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating AttestationChallenges table')

    await queryInterface.createTable('AttestationChallenges', {
      nonce: {
        type: Sequelize.TEXT,
        primaryKey: true,
        allowNull: false
      },
      uuid: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      platform: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      // SHA-256 hex of the presenting device's deviceIdString: redemption is bound to the
      // same device that fetched this challenge, not just to its (public) uuid+platform.
      deviceIdStringHash: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      createdAt: {
        type: Sequelize.BIGINT,
        allowNull: false
      },
      expiresAt: {
        type: Sequelize.BIGINT,
        allowNull: false
      },
      consumedAt: {
        type: Sequelize.BIGINT,
        allowNull: true
      }
    })

    await queryInterface.addIndex('AttestationChallenges', ['expiresAt'], {
      name: 'idx_AttestationChallenges_expiresAt'
    })

    console.log('✅ AttestationChallenges table created')
  },

  down: async (queryInterface) => {
    console.log('🔄 Dropping AttestationChallenges table')
    await queryInterface.dropTable('AttestationChallenges')
    console.log('✅ AttestationChallenges table dropped')
  }
}
