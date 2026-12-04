'use strict'

// Device-bound photo capture (Option A). One row per device: the app mints a 32-byte secret in
// SecureStore and registerDeviceSecret stores it here, keyed by the same device uuid the app has
// always sent. That secret — not the client-claimed uuid — is what lets createPhoto accept a
// signed capture record, so a caller that does not hold the registered secret cannot create photos
// as someone else's device.
//
// Deliberately off the repo defaults: the table and column names are fixed by the capture contract
// in the app (src/utils/deviceCredential.js), `uuid` is TEXT rather than Sequelize.UUID because it
// is an opaque client-generated device id, and `createdAt` is epoch milliseconds so expiry maths
// never has to parse a date string.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating device_secrets table')

    await queryInterface.createTable('device_secrets', {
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

    console.log('✅ device_secrets table created')
  },

  down: async (queryInterface, Sequelize) => {
    console.log('🔄 Dropping device_secrets table')
    await queryInterface.dropTable('device_secrets')
    console.log('✅ device_secrets table dropped')
  },
}
