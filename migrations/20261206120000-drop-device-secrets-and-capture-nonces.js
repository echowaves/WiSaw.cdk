'use strict'

// Rollback of the device-bound capture gate (Option A). The capture gate was rolled back in favour
// of launch-time platform device attestation (Apple App Attest / Google Play Integrity), so neither
// table is created by any migration anymore. Fresh databases never see them; databases that already
// applied 20261204120000-create-device-secrets.js and 20261204120001-create-capture-nonces.js get
// them dropped here.
//
// `DROP TABLE IF EXISTS` keeps this idempotent in both directions — it is a no-op on fresh
// databases and safe to re-run. The capture record is verification-only data (HMAC anchors were
// never trusted identities), so dropping it has no recovery hazard: nothing on the app side keeps
// a registration fingerprint once the gate is gone, and createPhoto on `main` never reads either
// table.

module.exports = {
  up: async (queryInterface) => {
    console.log('🔄 Dropping capture-gate tables (DeviceSecrets, CaptureNonces) if present')

    await queryInterface.sequelize.query('DROP TABLE IF EXISTS "DeviceSecrets"')
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS "CaptureNonces"')

    console.log('✅ Capture-gate tables dropped (or were never created)')
  },

  // Irreversible by nature: the dropped tables held the only copy of the (now-removed) signing
  // anchors. Nothing reads them, so there is no data to restore.
  down: async () => {
    throw new Error('Migration is irreversible: device-bound capture gate has been rolled back')
  }
}
