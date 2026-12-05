'use strict'

// Device-bound photo capture (Option A): every accepted capture nonce is recorded here so the same
// signed record can never buy a second photo row. createPhoto inserts the nonce in the same SQL
// statement as the photo row, so a nonce without a photo — or a photo without its nonce — cannot be
// committed even if the Lambda dies mid-write.
//
// Two recorded departures from .github/instructions/db-migrations.instructions.md (see its
// "Documented exceptions" section): `nonce` is TEXT rather than Sequelize.UUID because the capture
// contract admits opaque client strings that are not UUIDs, and `createdAt` is epoch milliseconds so
// expiry maths stays integer. The table name follows the convention.

module.exports = {
  up: async (queryInterface, Sequelize) => {
    console.log('🔄 Creating CaptureNonces table')

    await queryInterface.createTable('CaptureNonces', {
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

    // Backs the recorded follow-up that prunes expired nonces; without it that job is a full scan of
    // the busiest table this change writes.
    await queryInterface.addIndex('CaptureNonces', ['createdAt'], { name: 'idx_CaptureNonces_createdAt' })

    console.log('✅ CaptureNonces table created')
  },

  down: async (queryInterface, Sequelize) => {
    console.log('🔄 Dropping CaptureNonces table')
    await queryInterface.dropTable('CaptureNonces')
    console.log('✅ CaptureNonces table dropped')
  },
}
