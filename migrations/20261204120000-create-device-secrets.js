'use strict'

// Device-bound photo capture (Option A). One row per device: the app mints a 32-byte secret in
// SecureStore and registerDeviceSecret stores it here, keyed by the same device uuid the app has
// always sent. That secret — not the client-claimed uuid — is what lets createPhoto accept a
// signed capture record, so a caller that does not hold the registered secret cannot create photos
// as someone else's device.
//
// Two recorded departures from .github/instructions/db-migrations.instructions.md (see the
// "Documented exceptions" section there): `uuid` is TEXT rather than Sequelize.UUID because it is an
// opaque client-generated device id, and `createdAt` is epoch milliseconds so the capture window can
// be compared in exact integer ms. The table name follows the convention.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating DeviceSecrets table')

    await queryInterface.createTable('DeviceSecrets', {
      uuid: {
        type: Sequelize.TEXT,
        primaryKey: true,
        allowNull: false,
      },
      secret: {
        type: Sequelize.TEXT,
        allowNull: false,
      },
      createdAt: {
        type: Sequelize.BIGINT,
        allowNull: false,
      },
    })

    console.log('✅ DeviceSecrets table created')
  },

  // ROLLBACK HAZARD — read before running `npm run db:migrate:undo`. This table holds the only copy
  // of every device's signing anchor, and the app will not re-register while its locally stored secret
  // fingerprint still matches (WiSaw/src/utils/deviceCredential.js, ensureDeviceSecretRegistered). So
  // undoing this migration leaves every installed device uploading against a secret the server no
  // longer has: every createPhoto rejects as "Unregistered device" until each device is reinstalled.
  // Recovery path if it happens anyway: force a fresh registration on the device (clear its stored
  // credential) or restore the table from a backup taken before the undo.
  down: async (queryInterface, Sequelize) => {
    console.log('🔄 Dropping DeviceSecrets table — installed devices will need re-registration')
    await queryInterface.dropTable('DeviceSecrets')
    console.log('✅ DeviceSecrets table dropped')
  },
}
