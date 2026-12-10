'use strict'

// One row per device, keyed on the hash of the client-minted deviceIdString: the app attests
// once at launch with platform device attestation (Apple App Attest on iOS, Google Play
// Integrity on Android). recordDeviceAttestation verifies the proof and upserts the row keyed
// by deviceIdStringHash, so re-attestation under a rotated uuid updates the same row instead
// of superseding sibling devices — every requested attestation coexists.
//
// Recorded departure from .github/instructions/db-migrations.instructions.md (see its
// "Documented exceptions" section): `uuid` is TEXT rather than Sequelize.UUID and there is no
// surrogate UUID PK — the device uuid is an opaque client-generated id that earns no trust,
// while the natural key is the deviceIdString hash. `attestedAt` is epoch milliseconds so
// record age compares as plain integers. Nothing in the table is a secret: an attestation
// proof is public data; the raw deviceIdString crosses the wire on every attestation
// mutation but is never logged and never stored unhashed — only its SHA-256 hex is kept,
// and the only key material never leaves the device.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating DeviceAttestations table')

    await queryInterface.createTable('DeviceAttestations', {
      // SHA-256 hex of the client-minted per-device deviceIdString — the natural key.
      deviceIdStringHash: {
        type: Sequelize.TEXT,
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
        uq_DeviceAttestations_deviceIdStringHash: {
          fields: ['deviceIdStringHash']
        }
      }
    })

    // Serves the record-time cap query (keep the N most recent rows per uuid+platform);
    // non-unique on purpose — sibling devices of one identity coexist as separate rows.
    await queryInterface.addIndex('DeviceAttestations', ['uuid', 'platform'], {
      name: 'idx_DeviceAttestations_uuid_platform'
    })

    console.log('✅ DeviceAttestations table created')
  },

  down: async (queryInterface) => {
    console.log('🔄 Dropping DeviceAttestations table')
    await queryInterface.dropTable('DeviceAttestations')
    console.log('✅ DeviceAttestations table dropped')
  }
}
