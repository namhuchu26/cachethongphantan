// F4: nhật ký thao tác quản trị – ai đổi gì, lúc nào.
const { pool } = require('../infra/db');

async function audit(actor, action, entity, entityId, detail = {}, client = pool) {
  await client.query(
    `INSERT INTO audit_log (actor_id, actor_email, action, entity, entity_id, detail)
     VALUES ($1, (SELECT email FROM users WHERE id = $1), $2, $3, $4, $5)`,
    [actor?.id || null, action, entity, entityId == null ? null : String(entityId), JSON.stringify(detail)]);
}

async function listAudit({ page = 1, pageSize = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT id, actor_email, action, entity, entity_id, detail, created_at
       FROM audit_log ORDER BY id DESC LIMIT $1 OFFSET $2`, [pageSize, (page - 1) * pageSize]);
  return rows;
}

module.exports = { audit, listAudit };
