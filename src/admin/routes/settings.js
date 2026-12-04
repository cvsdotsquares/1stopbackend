const express = require('express');
const multer = require('multer');
const SettingsController = require('../controllers/settingsController');
const CronTestingController = require('../controllers/cronTestingController');
const { requireAdminSession, requireSuperAdmin } = require('../middleware/adminAuth');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function createSettingsRoutes(pool) {
  const router = express.Router();
  const controller = new SettingsController(pool);
  const cronTestingController = new CronTestingController(pool);

  router.get('/', requireAdminSession, (req, res) => controller.get(req, res));
  router.put('/', requireAdminSession, upload.any(), (req, res) =>
    controller.update(req, res)
  );

  router.get('/cron-jobs', requireAdminSession, requireSuperAdmin, (req, res) =>
    cronTestingController.list(req, res)
  );
  router.post('/cron-jobs/:jobId/run', requireAdminSession, requireSuperAdmin, (req, res) =>
    cronTestingController.run(req, res)
  );

  return router;
}

module.exports = createSettingsRoutes;
