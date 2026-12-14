const DEFAULT_PAGE_SIZE = 10;
const DEFAULT_RESULT_IDS = [1]; // itinary_result_options.id 1 = "Passed" (legacy fixed rule)

/** "3,5" / [3,5] / 3 → [3, 5] (positive, unique ints). */
function parseIdList(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = [];
  for (const item of raw) {
    const n = Number(String(item).trim());
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Course ids of a stored rule (falls back to legacy single course_id). */
function ruleCourseIds(row) {
  const ids = parseIdList(row?.course_ids);
  if (ids.length) return ids;
  const single = Number(row?.course_id);
  return single > 0 ? [single] : [];
}

/** Result option ids of a stored rule (defaults to Passed). */
function ruleResultIds(row) {
  const ids = parseIdList(row?.result_ids);
  return ids.length ? ids : [...DEFAULT_RESULT_IDS];
}

/** Adds course_ids / result_ids arrays and display names to rule rows. */
async function decorateRules(pool, rows) {
  if (!rows?.length) return rows || [];
  const courseIds = new Set();
  const resultIds = new Set();
  for (const row of rows) {
    ruleCourseIds(row).forEach((id) => courseIds.add(id));
    ruleResultIds(row).forEach((id) => resultIds.add(id));
  }
  const courseNames = new Map();
  const resultNames = new Map();
  if (courseIds.size) {
    const [cRows] = await pool.query('SELECT id, course_name FROM courses WHERE id IN (?)', [[...courseIds]]);
    for (const c of cRows || []) courseNames.set(Number(c.id), c.course_name);
  }
  if (resultIds.size) {
    const [rRows] = await pool.query('SELECT id, `option` AS name FROM itinary_result_options WHERE id IN (?)', [[...resultIds]]);
    for (const r of rRows || []) resultNames.set(Number(r.id), r.name);
  }
  return rows.map((row) => {
    const cIds = ruleCourseIds(row);
    const rIds = ruleResultIds(row);
    const courseList = cIds.map((id) => courseNames.get(id)).filter(Boolean);
    return {
      ...row,
      course_ids: cIds,
      result_ids: rIds,
      course_names: courseList,
      course_name: courseList.join(', ') || row.course_name || '',
      result_names: rIds.map((id) => resultNames.get(id)).filter(Boolean),
    };
  });
}

/** Validates selected courses/results exist; returns error message or null. */
async function validateSelections(pool, courseIds, resultIds) {
  if (!courseIds.length) return 'Please select at least one course';
  if (!resultIds.length) return 'Please select at least one result';
  const [cRows] = await pool.query('SELECT id FROM courses WHERE id IN (?)', [courseIds]);
  if ((cRows || []).length !== courseIds.length) return 'One or more selected courses do not exist';
  const [rRows] = await pool.query('SELECT id FROM itinary_result_options WHERE id IN (?)', [resultIds]);
  if ((rRows || []).length !== resultIds.length) return 'One or more selected results do not exist';
  return null;
}

/**
 * List automated emails with course join, search, and pagination
 */
async function listAutomatedEmails(pool, { page = 1, limit = DEFAULT_PAGE_SIZE, search = '', search_email = '', email_search = '', course_id = '' } = {}) {
  const pageNum = Math.max(1, Number(page) || 1);
  const pageSize = Math.max(1, Number(limit) || DEFAULT_PAGE_SIZE);
  const offset = (pageNum - 1) * pageSize;

  let where = ' WHERE 1=1 ';
  const params = [];

  const trimmedSearch = String(search || '').trim();
  if (trimmedSearch) {
    where += ' AND ae.subject LIKE ? ';
    params.push(`%${trimmedSearch}%`);
  }

  const trimmedEmailSearch = String(email_search || search_email || '').trim();
  if (trimmedEmailSearch) {
    where += ' AND ae.automated_email_content LIKE ? ';
    params.push(`%${trimmedEmailSearch}%`);
  }

  const courseIdNum = Number(course_id);
  if (courseIdNum > 0) {
    where += " AND (FIND_IN_SET(?, ae.course_ids) > 0 OR (ae.course_ids = '' AND ae.course_id = ?)) ";
    params.push(courseIdNum, courseIdNum);
  }

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM automated_emails ae
     ${where}`,
    params
  );
  const total = Number(countRow?.total) || 0;

  const [rows] = await pool.query(
    `SELECT
       ae.id,
       ae.day,
       ae.month,
       ae.year,
       ae.course_id,
       ae.course_ids,
       ae.result_ids,
       ae.subject,
       ae.automated_email_content,
       ae.status,
       ae.last_sent,
       ae.created,
       c.course_name
     FROM automated_emails ae
     LEFT JOIN courses c ON ae.course_id = c.id
     ${where}
     ORDER BY ae.id DESC
     LIMIT ?, ?`,
    [...params, offset, pageSize]
  );

  return {
    items: await decorateRules(pool, rows || []),
    pagination: {
      page: pageNum,
      limit: pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

/**
 * Get single automated email by ID
 */
async function getAutomatedEmailById(pool, emailId) {
  const id = Number(emailId);
  if (!Number.isFinite(id) || id <= 0) return null;

  const [rows] = await pool.query(
    `SELECT
       ae.id,
       ae.day,
       ae.month,
       ae.year,
       ae.course_id,
       ae.course_ids,
       ae.result_ids,
       ae.subject,
       ae.automated_email_content,
       ae.status,
       ae.last_sent,
       ae.created,
       c.course_name
     FROM automated_emails ae
     LEFT JOIN courses c ON ae.course_id = c.id
     WHERE ae.id = ?
     LIMIT 1`,
    [id]
  );

  if (!rows || !rows[0]) return null;
  const [decorated] = await decorateRules(pool, [rows[0]]);
  return decorated;
}

/** Result choices for the rule form (legacy itinerary result options, by weight). */
async function getResultOptionsList(pool) {
  const [rows] = await pool.query(
    'SELECT id, `option` AS name FROM itinary_result_options ORDER BY weight ASC, id ASC'
  );
  return rows || [];
}

/**
 * Get courses list for dropdown (non-deleted courses matching legacy)
 */
async function getCoursesList(pool, includeCourseId = null) {
  let query = "SELECT id, course_name FROM courses WHERE isDeleted = '0'";
  const params = [];
  const incIds = parseIdList(includeCourseId);
  if (incIds.length) {
    query += ' OR id IN (?)';
    params.push(incIds);
  }
  query += ' ORDER BY course_name ASC';
  const [rows] = await pool.query(query, params);
  return rows || [];
}

/**
 * Create automated email
 */
async function createAutomatedEmail(pool, data) {
  const courseIds = parseIdList(data.course_ids ?? data.course_id);
  const resultIds = data.result_ids !== undefined ? parseIdList(data.result_ids) : [...DEFAULT_RESULT_IDS];
  const subject = String(data.subject || '').trim();
  const content = String(data.automated_email_content || '').trim();
  const day = Math.max(0, parseInt(data.day, 10) || 0);
  const month = Math.max(0, parseInt(data.month, 10) || 0);
  const year = Math.max(0, parseInt(data.year, 10) || 0);
  const status = Number(data.status) === 0 ? 0 : 1;

  if (!subject) {
    return { ok: false, message: 'Subject is required' };
  }
  if (!content) {
    return { ok: false, message: 'Email content cannot be empty' };
  }
  const selectionError = await validateSelections(pool, courseIds, resultIds);
  if (selectionError) {
    return { ok: false, message: selectionError };
  }

  const [result] = await pool.query(
    `INSERT INTO automated_emails (
       course_id,
       course_ids,
       result_ids,
       subject,
       automated_email_content,
       day,
       month,
       year,
       status,
       last_sent
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '1970-01-01 00:00:00')`,
    [courseIds[0], courseIds.join(','), resultIds.join(','), subject, content, day, month, year, status]
  );

  return {
    ok: true,
    message: 'Automated email added successfully',
    id: result.insertId,
  };
}

/**
 * Update automated email
 */
async function updateAutomatedEmail(pool, emailId, data) {
  const id = Number(emailId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, message: 'Invalid automated email ID' };
  }

  const existing = await getAutomatedEmailById(pool, id);
  if (!existing) {
    return { ok: false, message: 'Automated email not found' };
  }

  const courseIds =
    data.course_ids !== undefined || data.course_id !== undefined
      ? parseIdList(data.course_ids ?? data.course_id)
      : existing.course_ids;
  const resultIds = data.result_ids !== undefined ? parseIdList(data.result_ids) : existing.result_ids;
  const subject = data.subject !== undefined ? String(data.subject || '').trim() : existing.subject;
  const content = data.automated_email_content !== undefined ? String(data.automated_email_content || '').trim() : existing.automated_email_content;
  const day = data.day !== undefined ? Math.max(0, parseInt(data.day, 10) || 0) : existing.day;
  const month = data.month !== undefined ? Math.max(0, parseInt(data.month, 10) || 0) : existing.month;
  const year = data.year !== undefined ? Math.max(0, parseInt(data.year, 10) || 0) : existing.year;
  const status = data.status !== undefined ? (Number(data.status) === 1 ? 1 : 0) : existing.status;

  if (!subject) {
    return { ok: false, message: 'Subject is required' };
  }
  if (!content) {
    return { ok: false, message: 'Email content cannot be empty' };
  }
  const selectionError = await validateSelections(pool, courseIds, resultIds);
  if (selectionError) {
    return { ok: false, message: selectionError };
  }

  await pool.query(
    `UPDATE automated_emails SET
       course_id = ?,
       course_ids = ?,
       result_ids = ?,
       subject = ?,
       automated_email_content = ?,
       day = ?,
       month = ?,
       year = ?,
       status = ?
     WHERE id = ?`,
    [courseIds[0], courseIds.join(','), resultIds.join(','), subject, content, day, month, year, status, id]
  );

  return {
    ok: true,
    message: 'Automated email updated successfully',
  };
}

/**
 * Toggle status of automated email
 */
async function toggleAutomatedEmailStatus(pool, emailId, newStatus = null) {
  const id = Number(emailId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, message: 'Invalid automated email ID' };
  }

  const existing = await getAutomatedEmailById(pool, id);
  if (!existing) {
    return { ok: false, message: 'Automated email not found' };
  }

  const targetStatus = newStatus !== null ? (Number(newStatus) === 1 ? 1 : 0) : (existing.status === 1 ? 0 : 1);

  await pool.query('UPDATE automated_emails SET status = ? WHERE id = ?', [targetStatus, id]);

  return {
    ok: true,
    message: 'Status updated successfully',
    status: targetStatus,
  };
}

/**
 * Delete automated email
 */
async function deleteAutomatedEmail(pool, emailId) {
  const id = Number(emailId);
  if (!Number.isFinite(id) || id <= 0) {
    return { ok: false, message: 'Invalid automated email ID' };
  }

  const [res] = await pool.query('DELETE FROM automated_emails WHERE id = ?', [id]);
  if (res.affectedRows === 0) {
    return { ok: false, message: 'Automated email not found' };
  }

  return {
    ok: true,
    message: 'Automated email deleted successfully',
  };
}

module.exports = {
  listAutomatedEmails,
  getAutomatedEmailById,
  getCoursesList,
  getResultOptionsList,
  ruleCourseIds,
  ruleResultIds,
  createAutomatedEmail,
  updateAutomatedEmail,
  toggleAutomatedEmailStatus,
  deleteAutomatedEmail,
};
