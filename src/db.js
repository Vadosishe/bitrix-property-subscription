const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/bitrix_tracker';
const pool = new Pool({ connectionString });

// Initialize DB schema for PostgreSQL
async function initDb() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Portals table
    await client.query(`
      CREATE TABLE IF NOT EXISTS portals (
        domain VARCHAR(255) PRIMARY KEY,
        member_id VARCHAR(255),
        access_token TEXT,
        refresh_token TEXT,
        license_key VARCHAR(255),
        license_status VARCHAR(50) DEFAULT 'free',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Subscriptions table
    await client.query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id SERIAL PRIMARY KEY,
        domain VARCHAR(255) REFERENCES portals(domain) ON DELETE CASCADE,
        entity_type_id INTEGER,
        property_name VARCHAR(255),
        property_label VARCHAR(255),
        target_webhook_url TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Logs table (for rate limiting and tracking webhook calls)
    await client.query(`
      CREATE TABLE IF NOT EXISTS logs (
        id SERIAL PRIMARY KEY,
        domain VARCHAR(255) REFERENCES portals(domain) ON DELETE CASCADE,
        event_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        status TEXT
      )
    `);

    // Dropdown / List Option mapping cache table (to resolve ID -> Label text)
    await client.query(`
      CREATE TABLE IF NOT EXISTS list_options_cache (
        id SERIAL PRIMARY KEY,
        domain VARCHAR(255) REFERENCES portals(domain) ON DELETE CASCADE,
        entity_type_id INTEGER,
        property_name VARCHAR(255),
        option_id VARCHAR(255),
        option_value VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uniq_option UNIQUE(domain, entity_type_id, property_name, option_id)
      )
    `);

    // History table (stores last 20 changes per item)
    await client.query(`
      CREATE TABLE IF NOT EXISTS field_history (
        id SERIAL PRIMARY KEY,
        domain VARCHAR(255) REFERENCES portals(domain) ON DELETE CASCADE,
        entity_type_id INTEGER,
        item_id INTEGER,
        field_name VARCHAR(255),
        field_label VARCHAR(255),
        old_value TEXT,
        old_value_text TEXT,
        new_value TEXT,
        new_value_text TEXT,
        changed_by_id INTEGER,
        changed_by_name VARCHAR(255),
        changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_history_item 
      ON field_history (domain, entity_type_id, item_id)
    `);

    // Users names cache
    await client.query(`
      CREATE TABLE IF NOT EXISTS users_cache (
        domain VARCHAR(255) REFERENCES portals(domain) ON DELETE CASCADE,
        user_id INTEGER,
        name VARCHAR(255),
        cached_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (domain, user_id)
      )
    `);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Failed to initialize PostgreSQL schema:', err);
    throw err;
  } finally {
    client.release();
  }
}

// Database helper functions
const dbQuery = {
  // Get portal by domain
  getPortal: async (domain) => {
    const res = await pool.query('SELECT * FROM portals WHERE domain = $1', [domain]);
    return res.rows[0];
  },

  // Save or update portal tokens
  savePortal: async (domain, memberId, accessToken, refreshToken) => {
    await pool.query(
      `INSERT INTO portals (domain, member_id, access_token, refresh_token) 
       VALUES ($1, $2, $3, $4) 
       ON CONFLICT (domain) DO UPDATE SET 
         member_id = EXCLUDED.member_id,
         access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token`,
      [domain, memberId, accessToken, refreshToken]
    );
  },

  // Update access token only (used during client verification)
  updateAccessToken: async (domain, accessToken) => {
    await pool.query(
      'UPDATE portals SET access_token = $1 WHERE domain = $2',
      [accessToken, domain]
    );
  },

  // Save license key
  updateLicense: async (domain, licenseKey, status) => {
    await pool.query(
      'UPDATE portals SET license_key = $1, license_status = $2 WHERE domain = $3',
      [licenseKey, status, domain]
    );
  },

  // Get active subscriptions for a portal
  getSubscriptions: async (domain) => {
    const res = await pool.query('SELECT * FROM subscriptions WHERE domain = $1 AND is_active = TRUE', [domain]);
    return res.rows || [];
  },

  // Get subscriptions for a specific entity type and domain
  getSubscriptionsByEntity: async (domain, entityTypeId) => {
    const res = await pool.query(
      'SELECT * FROM subscriptions WHERE domain = $1 AND entity_type_id = $2 AND is_active = TRUE',
      [domain, entityTypeId]
    );
    return res.rows || [];
  },

  // Add a subscription
  addSubscription: async (domain, entityTypeId, propertyName, propertyLabel, targetWebhookUrl) => {
    await pool.query(
      `INSERT INTO subscriptions (domain, entity_type_id, property_name, property_label, target_webhook_url) 
       VALUES ($1, $2, $3, $4, $5)`,
      [domain, entityTypeId, propertyName, propertyLabel, targetWebhookUrl]
    );
  },

  // Delete a subscription
  deleteSubscription: async (id, domain) => {
    await pool.query('DELETE FROM subscriptions WHERE id = $1 AND domain = $2', [id, domain]);
  },

  // Log webhook event
  logEvent: async (domain, status) => {
    await pool.query('INSERT INTO logs (domain, status) VALUES ($1, $2)', [domain, status]);
  },

  // Count webhook logs for domain today
  getTodayLogCount: async (domain) => {
    const res = await pool.query(
      `SELECT COUNT(*)::int as count FROM logs 
       WHERE domain = $1 AND event_time >= CURRENT_DATE`,
      [domain]
    );
    return res.rows[0] ? res.rows[0].count : 0;
  },

  // --- List Options Cache methods ---

  // Save or update option value cache
  saveListOption: async (domain, entityTypeId, propertyName, optionId, optionValue) => {
    await pool.query(
      `INSERT INTO list_options_cache (domain, entity_type_id, property_name, option_id, option_value)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (domain, entity_type_id, property_name, option_id) 
       DO UPDATE SET option_value = EXCLUDED.option_value`,
      [domain, entityTypeId, propertyName, optionId, optionValue]
    );
  },

  // Retrieve option value cache
  getListOption: async (domain, entityTypeId, propertyName, optionId) => {
    const res = await pool.query(
      `SELECT option_value FROM list_options_cache 
       WHERE domain = $1 AND entity_type_id = $2 AND property_name = $3 AND option_id = $4`,
      [domain, entityTypeId, propertyName, optionId]
    );
    return res.rows[0] ? res.rows[0].option_value : null;
  },

  // Clear cache for field
  clearListOptions: async (domain, entityTypeId, propertyName) => {
    await pool.query(
      `DELETE FROM list_options_cache 
       WHERE domain = $1 AND entity_type_id = $2 AND property_name = $3`,
      [domain, entityTypeId, propertyName]
    );
  },

  // Save new history change record and keep only the latest 20 changes per item
  addHistoryRecord: async (domain, entityTypeId, itemId, fieldName, fieldLabel, oldValue, oldValueText, newValue, newValueText, changedById, changedByName) => {
    await pool.query(
      `INSERT INTO field_history (domain, entity_type_id, item_id, field_name, field_label, old_value, old_value_text, new_value, new_value_text, changed_by_id, changed_by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [domain, entityTypeId, itemId, fieldName, fieldLabel, oldValue, oldValueText, newValue, newValueText, changedById, changedByName]
    );

    // Keep only the latest 20 history records per item
    await pool.query(
      `DELETE FROM field_history
       WHERE id IN (
         SELECT id FROM field_history
         WHERE domain = $1 AND entity_type_id = $2 AND item_id = $3
         ORDER BY changed_at DESC
         OFFSET 20
       )`,
      [domain, entityTypeId, itemId]
    );
  },

  // Retrieve change history for specific CRM item
  getItemHistory: async (domain, entityTypeId, itemId) => {
    const res = await pool.query(
      `SELECT * FROM field_history
       WHERE domain = $1 AND entity_type_id = $2 AND item_id = $3
       ORDER BY changed_at DESC`,
      [domain, entityTypeId, itemId]
    );
    return res.rows;
  },

  // Retrieve cached user name (valid for 24h)
  getUserCache: async (domain, userId) => {
    const res = await pool.query(
      `SELECT name FROM users_cache
       WHERE domain = $1 AND user_id = $2 AND cached_at > NOW() - INTERVAL '1 day'`,
      [domain, userId]
    );
    return res.rows[0]?.name;
  },

  // Cache user name
  saveUserCache: async (domain, userId, name) => {
    await pool.query(
      `INSERT INTO users_cache (domain, user_id, name, cached_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (domain, user_id) DO UPDATE
       SET name = EXCLUDED.name, cached_at = CURRENT_TIMESTAMP`,
      [domain, userId, name]
    );
  }
};

module.exports = {
  initDb,
  dbQuery,
  pool
};
