'use strict'

// Device-bound photo capture (Option A): every accepted capture nonce is recorded here so the same
// signed record can never buy a second photo row. createPhoto inserts the nonce in the same SQL
// statement as the photo row, so a nonce without a photo — or a photo without its nonce — cannot be
// committed even if the Lambda dies mid-write.
//
// Names and types are fixed by the capture contract in the app (src/utils/deviceCredential.js);
// `nonce` is TEXT rather than Sequelize.UUID because it is an opaque client-generated string, and
// `createdAt` is epoch milliseconds for cheap expiry maths.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating capture_nonces table')

    await queryInterface.createTable('capture_nonces', {
      nonce: {
        type: Sequelize.TEXT,
        primaryKey: true,
        allowNull: false,
      },
      createdAt: {
        type: Sequelize.BIGINT,
        allowNull: false,
      },
    })

    console.log('✅ capture_nonces table created')
  },

  down: async (queryInterface, Sequelize) => {
    console.log('🔄 Dropping capture_nonces table')
    await queryInterface.dropTable('capture_nonces')
    console.log('✅ capture_nonces table dropped')
  },
}
