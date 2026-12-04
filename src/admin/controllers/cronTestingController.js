const {
  getCronJobsOverview,
  runCronJobManually,
} = require('../services/cronManualRunnerService');

class CronTestingController {
  constructor(pool) {
    this.pool = pool;
  }

  list(req, res) {
    try {
      const data = getCronJobsOverview();
      return res.json({ success: true, data });
    } catch (err) {
      console.error('[ADMIN][CRON TESTING][LIST]', err.message);
      return res.status(500).json({
        success: false,
        message: 'Unable to load cron jobs',
      });
    }
  }

  async run(req, res) {
    const jobId = String(req.params.jobId || '').trim();
    if (!jobId) {
      return res.status(400).json({ success: false, message: 'Job id is required' });
    }

    const adminUser =
      req.session?.loggedinAdmin?.admin_username ||
      req.session?.admin ||
      'admin';

    try {
      const result = await runCronJobManually(this.pool, jobId, {
        triggeredBy: adminUser,
      });

      if (!result.ok) {
        const status = result.message === 'Unknown cron job' ? 404 : 500;
        return res.status(status).json({ success: false, message: result.message });
      }

      return res.json({
        success: true,
        message: result.message,
        data: {
          jobId: result.jobId,
          durationMs: result.durationMs,
        },
      });
    } catch (err) {
      console.error('[ADMIN][CRON TESTING][RUN]', err.message);
      return res.status(500).json({
        success: false,
        message: 'Failed to run cron job',
      });
    }
  }
}

module.exports = CronTestingController;