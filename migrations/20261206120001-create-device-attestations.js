'use strict'

// One row per device and platform: the app attests once at launch with platform device
// attestation (Apple App Attest on iOS, Google Play Integrity on Android). recordDeviceAttestation
// verifies the proof and upserts the row keyed by (uuid, platform), so the record is
// superseded when the device re-attests (reinstall, key loss, platform change).
//
// Recorded departure from .github/instructions/db-migrations.instructions.md: `uuid` is TEXT
// rather than Sequelize.UUID and the pair is the natural key (no surrogate UUID PK), following
// the same exception the rolled-back DeviceSecrets migration documented — the device uuid is an
// opaque client-generated id that earns no trust. `attestedAt` is epoch milliseconds so record
// age compares as plain integers. Nothing in the table is a secret: an attestation proof is
// public data, and the only key material never leaves the device.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating DeviceAttestations table')

    await queryInterface.createTable('DeviceAttestations', {
      uuid: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      platform: {
        type: Sequelize.TEXT,
        allowNull: false
      },
      keyId: {
        type: Sequelize.TEXT,
        allowNull: true
      },
      // App Attest public key + environment: stored so the later assertion-binding
      // epic can verify assertions without re-attestation. Null for Android rows.
      publicKey: {
        type: Sequelize.TEXT,
        allowNull: true
      },
      environment: {
        type: Sequelize.TEXT,
        allowNull: true
      },
      attestedAt: {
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
    }, {
      uniqueKeys: {
        uq_DeviceAttestations_uuid_platform: {
          fields: ['uuid', 'platform']
        }
      }
    })

    console.log('✅ DeviceAttestations table created')
  },

  down: async (queryInterface) => {
    console.log('🔄 Dropping DeviceAttestations table')
    await queryInterface.dropTable('DeviceAttestations')
    console.log('✅ DeviceAttestations table dropped')
  }
}
