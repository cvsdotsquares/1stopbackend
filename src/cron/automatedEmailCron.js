const cron = require('node-cron');
const { transporter, getMailFrom, getMailFromAddress, getReplyTo } = require('../utils/emailService');
const { replaceTokens } = require('../utils/tokenReplacer');
const { ruleCourseIds, ruleResultIds } = require('../admin/services/automatedEmailsService');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Public site base URL (with trailing slash) for links and images in emails.
 * A localhost PHP_SITE_URL can't be loaded by mail clients, so fall back to SITE_URL.
 */
function resolveEmailSiteUrl() {
  const candidates = [process.env.PHP_SITE_URL, process.env.SITE_URL, 'https://www.1stopinstruction.com/'];
  const pick =
    candidates.find((u) => u && !/\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(String(u))) ||
    candidates[candidates.length - 1];
  const url = String(pick).trim().replace(/^http:\/\//i, 'https://');
  return url.endsWith('/') ? url : `${url}/`;
}

/**
 * Legacy admin/Emails/html/automated_email_layout.php: 1Stop header, "Dear {first name}",
 * rule content, Kind Regards + contact block, Roadcraft strap, links, unsubscribe, footer.
 * {id} (unsubscribe link) is replaced by the caller.
 */
function buildAutomatedEmailHtml({ siteUrl, firstName, content, siteContact, siteEmail }) {
  const font = 'font-family:Arial,sans-serif;';
  const contact = escapeHtml(siteContact || '0800 848 8418');
  const email = escapeHtml(siteEmail || 'info@1stopinstruction.com');
  return `<!DOCTYPE html>
<html>
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=0" />
  <title>1stopinstruction.com</title>
</head>
<body style="margin:0; padding:0;">
  <div align="center">
    <table width="800" border="0" align="center" style="background:#f5f5f5; border:1px solid #e0e0e0; padding:5px;">
      <tbody>
        <tr>
          <td><img src="${siteUrl}images/header-img.jpg" width="784" height="177" alt="1 Stop Instruction" style="display:block;" /></td>
        </tr>
        <tr>
          <td>
            <table width="100%" border="0" style="background:#ffffff; padding:10px; margin:0;">
              <tbody>
                <tr>
                  <td style="font-size:9pt;${font}">
                    Dear ${escapeHtml(String(firstName || '').trim() || 'Student')},
                    <p></p>
                    ${content || ''}
                    <p></p>
                  </td>
                </tr>
                <tr>
                  <td style="color:black;font-size:9pt;${font}">Kind Regards,</td>
                </tr>
                <tr>
                  <td>
                    <table width="100%" border="0">
                      <tbody>
                        <tr>
                          <td colspan="2">
                            <p style="margin:8px 0;"><b><i><span style="font-size:13.5pt;${font}">1 Stop Instruction</span></i></b></p>
                          </td>
                        </tr>
                        <tr>
                          <td align="left" valign="middle">
                            <a href="${siteUrl}"><img src="${siteUrl}images/logo.png" width="90" alt="1 Stop Instruction" /></a>
                          </td>
                          <td width="45%" valign="top" style="width:45%;">
                            <p style="margin:0;font-size:9pt;${font}color:navy;">
                              <strong>Contact:</strong><br />
                              Tel: <a href="tel:02085977333">020 8597 7333</a><br />
                              Freephone: <a href="tel:${contact.replace(/\s+/g, '')}">${contact}</a><br />
                              Email: <a href="mailto:${email}">${email}</a><br />
                              Web: <a href="${siteUrl}">${siteUrl}</a>
                            </p>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
              </tbody>
            </table>
          </td>
        </tr>
        <tr>
          <td>
            <p align="center" style="text-align:center;background:#e6e6e8;margin:0;padding:6px 0;"><b><i><span style="font-size:10pt;${font}">"Roadcraft professionals for all categories of driving"</span></i></b></p>
            <p style="${font}text-align:center;font-size:9.5pt;">Please visit our website for <a href="${siteUrl}contactus">directions</a> and our <a href="${siteUrl}termsandconditions">terms &amp; conditions</a></p>
            <p style="${font}text-align:center;font-size:9.5pt;">You may <a href="${siteUrl}users/unsubscribe/{id}">unsubscribe</a> at any time</p>
            <p style="margin-bottom:0;"><img src="${siteUrl}images/footer-img.jpg" width="786" height="55" alt="" /></p>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

/**
 * Course-linked automated follow-up emails cron.
 * Mirrors legacy admin/cron/automated_email_cron.php
 */
class AutomatedEmailCron {
  constructor(pool) {
    this.pool = pool;
    this.isRunning = false;
  }

  calculateTargetDate(rule) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');

    if (Number(rule.year) > 0) {
      d.setFullYear(d.getFullYear() - Number(rule.year));
    } else if (Number(rule.month) > 0) {
      d.setMonth(d.getMonth() - Number(rule.month));
    } else if (Number(rule.day) > 0) {
      d.setDate(d.getDate() - Number(rule.day));
    } else {
      return null;
    }

    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * @param {object} [opts]
   * @param {number} [opts.onlyRuleId] Test helper: run just this rule (even if Inactive).
   * @param {boolean} [opts.dryRun] Test helper: list matches only — no email, no log, no last_sent.
   * @param {boolean} [opts.skipDailyGuard] Test helper: resend even if already sent today.
   */
  async processAutomatedEmails({ onlyRuleId = 0, dryRun = false, skipDailyGuard = false } = {}) {
    if (this.isRunning) {
      console.log('[AUTOMATED EMAIL CRON] Previous execution still running, skipping...');
      return;
    }

    this.isRunning = true;
    try {
      console.log('[AUTOMATED EMAIL CRON] Scanning active automated email rules...');

      const ruleId = Number(onlyRuleId) || 0;
      const [activeRules] = await this.pool.query(
        `SELECT id, course_id, course_ids, result_ids, subject, automated_email_content, day, month, year
         FROM automated_emails
         WHERE ${ruleId ? 'id = ?' : 'status = 1'}`,
        ruleId ? [ruleId] : []
      );

      if (!activeRules || activeRules.length === 0) {
        console.log(
          ruleId
            ? `[AUTOMATED EMAIL CRON] No automated email rule with id ${ruleId}`
            : '[AUTOMATED EMAIL CRON] No active automated email rules found'
        );
        return;
      }

      const siteUrl = resolveEmailSiteUrl();
      const [settingsRows] = await this.pool.query(
        'SELECT site_contact, site_email FROM settings LIMIT 1'
      );
      const siteSettings = settingsRows?.[0] || {};

      for (const rule of activeRules) {
        const targetDate = this.calculateTargetDate(rule);
        if (!targetDate) {
          continue;
        }

        const courseIds = ruleCourseIds(rule);
        const resultIds = ruleResultIds(rule);
        if (!courseIds.length || !resultIds.length) {
          continue;
        }

        const [passedAttendees] = await this.pool.query(
          `SELECT
             ba.id AS attendee_id,
             ba.booking_ref,
             ba.first_name,
             ba.sur_name,
             ba.email,
             sdr.report_day
           FROM student_daily_report sdr
           JOIN bookings b ON b.id = sdr.booking_id
           JOIN booking_attendees ba ON ba.booking_id = b.id
           WHERE b.status = 1
             AND IFNULL(b.on_hold, 0) = 0
             AND sdr.report IN (?)
             AND ba.autoreminder_email = 1
             AND b.course_id IN (?)
             AND DATE(sdr.report_day) = ?
             AND ba.email IS NOT NULL
             AND TRIM(ba.email) != ''`,
          [resultIds, courseIds, targetDate]
        );

        if (!passedAttendees || passedAttendees.length === 0) {
          if (ruleId) {
            console.log(
              `[AUTOMATED EMAIL CRON] Rule #${rule.id} matched 0 students: needs a result in [${resultIds.join(', ')}] ` +
                `dated ${targetDate} on course [${courseIds.join(', ')}] (booking confirmed, not on hold, reminders on, email set)`
            );
          }
          continue;
        }

        console.log(
          `[AUTOMATED EMAIL CRON] Rule #${rule.id} ("${rule.subject}") matched ${passedAttendees.length} student(s) from ${targetDate}`
        );

        if (dryRun) {
          for (const student of passedAttendees) {
            console.log(
              `[AUTOMATED EMAIL CRON][DRY RUN] rule #${rule.id} would email booking ref ${student.booking_ref}`
            );
          }
          continue;
        }

        let sentForThisRule = false;

        for (const student of passedAttendees) {
          const email = String(student.email || '').trim();
          if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            continue;
          }

          // Idempotency guard: prevent duplicate sends today
          const [alreadySent] = await this.pool.query(
            `SELECT id FROM email_logs
             WHERE type = 'Automated Email'
               AND book_ref = ?
               AND subject = ?
               AND DATE(created) = CURDATE()
             LIMIT 1`,
            [student.booking_ref, rule.subject]
          );

          if (!skipDailyGuard && alreadySent && alreadySent.length > 0) {
            if (ruleId) {
              console.log(
                `[AUTOMATED EMAIL CRON] Skipped ref ${student.booking_ref}: rule #${rule.id} already sent it today`
              );
            }
            continue;
          }

          // Obfuscate / encode attendee id
          const randPrefix = Math.floor(Math.random() * 900) + 100;
          const encodedId = randPrefix + Buffer.from(String(student.attendee_id)).toString('base64');

          let rawContent = rule.automated_email_content || '';
          try {
            rawContent = await replaceTokens(this.pool, rawContent);
          } catch (tErr) {
            console.warn('[AUTOMATED EMAIL CRON] Token replace warning:', tErr.message);
          }
          rawContent = rawContent.replace(/{id}/g, encodedId);

          const html = buildAutomatedEmailHtml({
            siteUrl,
            firstName: student.first_name,
            content: rawContent,
            siteContact: siteSettings.site_contact,
            siteEmail: siteSettings.site_email,
          }).replace(/{id}/g, encodedId);

          const recipientEmail = (process.env.CRON_EMAILS_OVERRIDE_TO || email).trim();
          const mailOptions = {
            from: getMailFrom(),
            ...(getReplyTo() ? { replyTo: getReplyTo() } : {}),
            to: recipientEmail,
            subject: rule.subject,
            html,
          };

          let emailStatus = 0;
          try {
            await transporter.sendMail(mailOptions);
            emailStatus = 1;
            sentForThisRule = true;
            console.log(
              recipientEmail === email
                ? `[AUTOMATED EMAIL CRON] Sent "${rule.subject}" to ${email} (ref: ${student.booking_ref})`
                : `[AUTOMATED EMAIL CRON] Sent "${rule.subject}" to ${recipientEmail} (override; ref: ${student.booking_ref})`
            );
          } catch (sendErr) {
            console.error(`[AUTOMATED EMAIL CRON] Error sending to ${recipientEmail}:`, sendErr.message);
          } finally {
            try {
              await this.pool.query(
                `INSERT INTO email_logs (\`to\`, cc, bcc, \`from\`, subject, email_content, email_by, status, type, book_ref, created)
                 VALUES (?, '', '', ?, ?, ?, 'a', ?, 'Automated Email', ?, NOW())`,
                [
                  recipientEmail,
                  getMailFromAddress(),
                  rule.subject,
                  html,
                  emailStatus,
                  student.booking_ref || '',
                ]
              );
            } catch (logErr) {
              console.error('[AUTOMATED EMAIL CRON] Error saving email_log:', logErr.message);
            }
          }
        }

        if (sentForThisRule) {
          await this.pool.query(
            'UPDATE automated_emails SET last_sent = NOW() WHERE id = ?',
            [rule.id]
          );
        }
      }
    } catch (error) {
      console.error('[AUTOMATED EMAIL CRON] Error in processAutomatedEmails:', error);
    } finally {
      this.isRunning = false;
    }
  }

  start() {
    // Run daily at 07:00 AM
    cron.schedule('0 7 * * *', () => {
      this.processAutomatedEmails();
    });

    console.log('[AUTOMATED EMAIL CRON] Scheduled to run daily at 07:00 AM');
  }
}

module.exports = AutomatedEmailCron;
