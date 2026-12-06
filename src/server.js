require('dotenv').config();
const fastify = require('fastify')({ logger: true });
const path = require('path');
const cors = require('@fastify/cors');
const formbody = require('@fastify/formbody');
const fastifyStatic = require('@fastify/static');
const axios = require('axios');

const { initDb, dbQuery, pool } = require('./db');
const { initRedis, redisClient } = require('./redis');
const { bitrixApi } = require('./bitrix');
const { startWorker } = require('./worker');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// Register plugins
fastify.register(cors);
fastify.register(formbody);
fastify.register(fastifyStatic, {
  root: path.join(__dirname, '..', 'public'),
  prefix: '/'
});

// Auth middleware helper
async function verifyBitrixAuth(request, reply) {
  const domain = request.headers['x-bitrix-domain'];
  const token = request.headers['x-bitrix-token'];
  const refreshToken = request.headers['x-bitrix-refresh-token'];
  const memberId = request.headers['x-bitrix-member-id'];
  const isAdminHeader = request.headers['x-bitrix-is-admin'] === 'Y';

  if (!domain || !token) {
    reply.status(401).send({ error: 'Missing Bitrix credentials in headers' });
    throw new Error('Unauthorized');
  }

  try {
    // Verify against Bitrix24 by calling app.info.json directly with the client's token
    const res = await axios.post(`https://${domain}/rest/app.info.json`, { auth: token });
    if (!res.data || !res.data.result) {
      reply.status(401).send({ error: 'Invalid Bitrix token' });
      throw new Error('Unauthorized');
    }

    // ONLY save/update the tokens in the database if the user is verified as an administrator!
    if (isAdminHeader) {
      if (refreshToken && memberId) {
        await dbQuery.savePortal(domain, memberId, token, refreshToken);
      } else {
        await dbQuery.updateAccessToken(domain, token);
      }
    }

    request.bitrixDomain = domain;
  } catch (err) {
    console.error('verifyBitrixAuth error:', err.response?.data || err.message);
    reply.status(401).send({ error: 'Auth verification failed', details: err.message });
    throw new Error('Unauthorized');
  }
}

// Map Bitrix webhook event name to entityTypeId
function getEntityTypeIdFromEvent(event, body) {
  switch (event) {
    case 'ONCRMLEADUPDATE': return 1;
    case 'ONCRMDEALUPDATE': return 2;
    case 'ONCRMCONTACTUPDATE': return 3;
    case 'ONCRMCOMPANYUPDATE': return 4;
    case 'ONCRMDYNAMICITEMUPDATE':
      // For SPA, ENTITY_TYPE_ID is passed in data[FIELDS][ENTITY_TYPE_ID]
      const fields = body['data[FIELDS]'] || {};
      const spaTypeId = fields['ENTITY_TYPE_ID'] || body['data[FIELDS][ENTITY_TYPE_ID]'];
      return spaTypeId ? parseInt(spaTypeId, 10) : null;
    default:
      return null;
  }
}

// ------------------- API ROUTES -------------------

// Install endpoint (handles iframe load from Bitrix24 on install)
fastify.post('/install', async (request, reply) => {
  const body = request.body || {};
  const query = request.query || {};
  
  const domain = body['auth[domain]'] || body.domain || body.DOMAIN || query.domain || query.DOMAIN;
  const accessToken = body['auth[access_token]'] || body.access_token || body.AUTH_ID || body.auth_id || query.auth_id || query.AUTH_ID;
  const refreshToken = body['auth[refresh_token]'] || body.refresh_token || body.REFRESH_ID || body.refresh_id || query.refresh_id || query.REFRESH_ID;
  const memberId = body['auth[member_id]'] || body.member_id || body.MEMBER_ID || query.member_id || query.MEMBER_ID;

  if (!domain || !accessToken) {
    return reply.status(400).send('Invalid install payload: missing auth credentials');
  }

  try {
    // Save portal credentials
    await dbQuery.savePortal(domain, memberId, accessToken, refreshToken);
    
    // Serve the installation completion HTML
    reply.type('text/html').send(`
      <!DOCTYPE html>
      <html>
      <head>
        <script src="https://api.bitrix24.com/api/v1/"></script>
      </head>
      <body>
        <p>Установка приложения завершается...</p>
        <script>
          BX24.init(function() {
            // Register webhooks dynamically
            const handlerUrl = window.location.origin + '/webhook/bitrix';
            const events = ['ONCRMLEADUPDATE', 'ONCRMDEALUPDATE', 'ONCRMCONTACTUPDATE', 'ONCRMCOMPANYUPDATE', 'ONCRMDYNAMICITEMUPDATE'];
            
            let completed = 0;
            events.forEach(event => {
              BX24.callMethod('event.bind', { event: event, handler: handlerUrl }, function(res) {
                console.log('Bound event ' + event, res);
                completed++;
                if (completed === events.length) {
                  BX24.installFinish();
                }
              });
            });
          });
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    fastify.log.error('Install error:', err);
    reply.status(500).send(`Ошибка установки: ${err.message}`);
  }
});

// UI Route (main entry point inside Bitrix24 iframe)
fastify.get('/config', (request, reply) => {
  reply.sendFile('index.html');
});
fastify.post('/config', (request, reply) => {
  reply.sendFile('index.html');
});

// Get CRM entity types list
fastify.get('/api/entities', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  try {
    const types = await bitrixApi.getEntityTypes(domain);
    reply.send(types);
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Get fields list for selected entity type
fastify.get('/api/fields', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  const entityTypeId = parseInt(request.query.entityTypeId, 10);

  if (isNaN(entityTypeId)) {
    return reply.status(400).send({ error: 'Missing or invalid entityTypeId' });
  }

  try {
    const fields = await bitrixApi.getEntityFields(domain, entityTypeId);
    reply.send(fields);
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Get subscriptions list
fastify.get('/api/subscriptions', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  try {
    const list = await dbQuery.getSubscriptions(domain);
    reply.send(list);
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Get change history for specific CRM item
fastify.get('/api/history', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  const entityTypeId = parseInt(request.query.entityTypeId, 10);
  const itemId = parseInt(request.query.itemId, 10);

  if (isNaN(entityTypeId) || isNaN(itemId)) {
    return reply.status(400).send({ error: 'Missing or invalid entityTypeId or itemId' });
  }

  try {
    const list = await dbQuery.getItemHistory(domain, entityTypeId, itemId);
    reply.send(list);
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Create subscription
fastify.post('/api/subscribe', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  const { entityTypeId, propertyName, propertyLabel, targetWebhookUrl } = request.body;

  if (!entityTypeId || !propertyName || !targetWebhookUrl) {
    return reply.status(400).send({ error: 'Missing required parameters' });
  }

  try {
    // 1. Verify license limits
    const portal = await dbQuery.getPortal(domain);
    const count = (await dbQuery.getSubscriptions(domain)).length;
    
    const isFree = !portal || portal.license_status === 'free';
    if (isFree && count >= 1) {
      return reply.status(403).send({ 
        error: 'Достигнут лимит бесплатной версии (максимум 1 подписка). Пожалуйста, введите лицензионный ключ.' 
      });
    }

    // 2. Ensure hash field is created automatically in Bitrix24
    await bitrixApi.ensureHashFieldCreated(domain, parseInt(entityTypeId, 10));

    // 3. Cache dropdown/stage text options for this field
    await bitrixApi.cacheFieldOptions(domain, parseInt(entityTypeId, 10), propertyName);

    // 4. Save subscription
    await dbQuery.addSubscription(domain, parseInt(entityTypeId, 10), propertyName, propertyLabel, targetWebhookUrl);
    
    reply.send({ success: true });
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Delete subscription
fastify.delete('/api/subscriptions/:id', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  const id = parseInt(request.params.id, 10);

  try {
    await dbQuery.deleteSubscription(id, domain);
    reply.send({ success: true });
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Get license status
fastify.get('/api/license/status', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  try {
    const portal = await dbQuery.getPortal(domain);
    reply.send({
      licenseStatus: portal ? portal.license_status : 'free',
      licenseKey: portal ? portal.license_key : ''
    });
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Update license key
fastify.post('/api/license', async (request, reply) => {
  await verifyBitrixAuth(request, reply);
  const domain = request.bitrixDomain;
  const { licenseKey } = request.body;

  if (!licenseKey) {
    return reply.status(400).send({ error: 'Missing licenseKey' });
  }

  try {
    // Special rollback backdoor key
    if (licenseKey === 'KEY-RESET-FREE') {
      await dbQuery.updateLicense(domain, '', 'free');
      await redisClient.clearCachedLicense(domain); // Reset cache
      return reply.send({
        success: true,
        status: 'free',
        message: 'Лицензия успешно сброшена до Free!'
      });
    }

    // Simple mock verification logic:
    // If the key starts with 'KEY-', we validate it as active. In prod, call your billing site API.
    const isValid = licenseKey.startsWith('KEY-') && licenseKey.length > 8;
    const status = isValid ? 'active' : 'free';

    await dbQuery.updateLicense(domain, licenseKey, status);
    await redisClient.clearCachedLicense(domain); // Reset cache

    reply.send({ 
      success: isValid, 
      status: status,
      message: isValid ? 'Лицензия успешно активирована!' : 'Неверный лицензионный ключ'
    });
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// Bind portal tokens to current user if they are an administrator (Check Connection)
fastify.post('/api/connection/bind', async (request, reply) => {
  const domain = request.headers['x-bitrix-domain'];
  const token = request.headers['x-bitrix-token'];
  const refreshToken = request.headers['x-bitrix-refresh-token'];
  const memberId = request.headers['x-bitrix-member-id'];

  if (!domain || !token) {
    return reply.status(400).send({ error: 'Не переданы параметры авторизации Битрикс24' });
  }

  try {
    // 1. Verify token validity and user admin rights via user.admin
    const adminRes = await axios.post(`https://${domain}/rest/user.admin.json`, { auth: token });
    const isAdmin = adminRes.data && adminRes.data.result === true;

    if (!isAdmin) {
      return reply.status(403).send({ error: 'Вы должны иметь права Администратора, чтобы привязать связь.' });
    }

    // 2. Fetch current user info to display their name
    let userName = 'Администратор';
    try {
      const userRes = await axios.post(`https://${domain}/rest/user.current.json`, { auth: token });
      if (userRes.data && userRes.data.result) {
        const u = userRes.data.result;
        userName = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim() || 'Администратор';
      }
    } catch (e) {
      console.warn('Could not fetch user name details:', e.message);
    }

    // 3. Save tokens in portals table (this locks them as the primary tokens for background tasks)
    if (refreshToken && memberId) {
      await dbQuery.savePortal(domain, memberId, token, refreshToken);
      console.log(`Admin Connection Bound: ${domain} by ${userName}`);
      reply.send({ success: true, message: `Связь успешно проверена! Администратор: ${userName}. Все действия привязаны к вашим правам.` });
    } else {
      await dbQuery.updateAccessToken(domain, token);
      reply.send({ success: true, message: `Связь проверена (оффлайн-доступ ограничен)! Администратор: ${userName}.` });
    }
  } catch (err) {
    const errMsg = err.response?.data?.error_description || err.message;
    reply.status(500).send({ error: `Ошибка проверки связи: ${errMsg}` });
  }
});

// ------------------- ADMINISTRATIVE API (INTERNAL / SITE INTEGRATION) -------------------

// Manual portal activation endpoint for the Website Simulated Checkout / Admin Panel
fastify.post('/api/admin/activate', async (request, reply) => {
  const adminPass = request.headers['x-admin-password'] || (request.body && request.body.password);
  const expectedPass = process.env.ADMIN_PASSWORD || '123';
  
  if (adminPass !== expectedPass) {
    return reply.status(403).send({ error: 'Forbidden: Invalid Admin Password' });
  }

  let { domain, status } = request.body || {};
  if (!domain) {
    return reply.status(400).send({ error: 'Missing domain parameter' });
  }

  // Sanitize input domain name to prevent protocol mismatches
  domain = domain.trim().toLowerCase();
  domain = domain.replace(/^https?:\/\//i, '');
  domain = domain.split('/')[0];
  domain = domain.split(':')[0];

  try {
    const licenseStatus = status === 'free' ? 'free' : 'active';
    const fakeKey = licenseStatus === 'active' ? 'KEY-ADMIN-ACTIVATED-' + Date.now() : '';
    
    // Ensure portal is initialized in DB (even if they haven't opened the app yet)
    let portal = await dbQuery.getPortal(domain);
    if (!portal) {
      await dbQuery.savePortal(domain, 'UNKNOWN', 'NONE', 'NONE');
    }

    await dbQuery.updateLicense(domain, fakeKey, licenseStatus);
    await redisClient.clearCachedLicense(domain); // Clear cache

    reply.send({ 
      success: true, 
      domain, 
      status: licenseStatus,
      message: `Portal ${domain} status updated to ${licenseStatus}`
    });
  } catch (err) {
    reply.status(500).send({ error: err.message });
  }
});

// ------------------- WEBHOOK RECEIVER -------------------

// Fast receiver for incoming webhooks from Bitrix24
fastify.post('/webhook/bitrix', async (request, reply) => {
  const body = request.body || {};
  const event = body.event;
  const domain = body['auth[domain]'] || (body.auth && body.auth.domain);
  const memberId = body['auth[member_id]'] || (body.auth && body.auth.member_id);

  // Extract element ID
  const fields = body['data[FIELDS]'] || {};
  const itemId = fields['ID'] || body['data[FIELDS][ID]'];

  if (process.env.DEBUG_MODE === 'true') {
    console.log(`[DEBUG] Webhook endpoint hit: event=${event}, domain=${domain}, itemId=${itemId}`);
  }

  if (!domain || !event || !itemId) {
    if (process.env.DEBUG_MODE === 'true') {
      console.log(`[DEBUG] Webhook ignored due to missing parameters (domain=${domain}, event=${event}, itemId=${itemId})`);
    }
    // Return 200 to Bitrix anyway to avoid retries on bad format
    return reply.send({ status: 'ignored', reason: 'invalid format' });
  }

  try {
    // 1. Quick check: Is portal registered?
    let portal = await dbQuery.getPortal(domain);
    if (!portal) {
      if (process.env.DEBUG_MODE === 'true') {
        console.log(`[DEBUG] Webhook from unregistered portal ${domain}. Attempting auto-registration...`);
      }
      // Auto-register if member_id is provided, though usually it's installed
      if (memberId && body['auth[access_token]']) {
        await dbQuery.savePortal(domain, memberId, body['auth[access_token]'], body['auth[refresh_token]']);
        portal = { domain, license_status: 'free' };
      } else {
        if (process.env.DEBUG_MODE === 'true') {
          console.log(`[DEBUG] Webhook ignored: portal ${domain} not registered and missing auth credentials`);
        }
        return reply.send({ status: 'ignored', reason: 'portal not registered' });
      }
    }

    // 2. Quick check: License status (via Redis to avoid DB load)
    let license = await redisClient.getCachedLicense(domain);
    if (!license) {
      license = portal.license_status || 'free';
      await redisClient.cacheLicense(domain, license);
    }

    // 3. Map event to entityTypeId
    const entityTypeId = getEntityTypeIdFromEvent(event, body);
    if (!entityTypeId) {
      if (process.env.DEBUG_MODE === 'true') {
        console.log(`[DEBUG] Webhook ignored: unsupported event ${event}`);
      }
      return reply.send({ status: 'ignored', reason: 'unsupported event' });
    }

    if (process.env.DEBUG_MODE === 'true') {
      console.log(`[DEBUG] Scheduling debounce in Redis for domain=${domain}, entityTypeId=${entityTypeId}, itemId=${itemId}`);
    }

    // 4. Send to Redis debounce queue
    await redisClient.debounce(domain, entityTypeId, itemId);
    
    reply.send({ status: 'accepted', run: 'debounce scheduled' });
  } catch (err) {
    console.error('[ERROR] Webhook processing error:', err.message);
    reply.send({ status: 'error', details: err.message });
  }
});

// Background token refresher loop (runs once a day to prevent refresh_token expiration)
function startTokenRefresher() {
  setInterval(async () => {
    try {
      console.log('Background Refresher: Refreshing tokens for active portals...');
      const res = await pool.query('SELECT * FROM portals');
      const portals = res.rows || [];
      
      for (const portal of portals) {
        // Only refresh if we have tokens (skip mock placeholders)
        if (portal.refresh_token && portal.refresh_token !== 'NONE') {
          try {
            // Trigger oauth token refresh (bitrixApi will handle API call and save)
            await bitrixApi.callMethod(portal.domain, 'user.current');
            console.log(`Background Refresher: Successfully refreshed token for ${portal.domain}`);
          } catch (e) {
            console.error(`Background Refresher: Failed to refresh token for ${portal.domain}:`, e.message);
          }
        }
      }
    } catch (err) {
      console.error('Background Refresher error:', err.message);
    }
  }, 24 * 3600 * 1000); // 24 hours
}

// Start fastify server
async function startServer() {
  try {
    // Init Database
    await initDb();
    fastify.log.info('Database initialized.');

    // Init Redis
    initRedis();
    fastify.log.info('Redis connection initialized.');

    // Start Worker
    startWorker();

    // Start Token Refresher
    startTokenRefresher();

    await fastify.listen({ port: PORT, host: HOST });
    console.log(`Server is running at http://${HOST}:${PORT}`);
  } catch (err) {
    console.error('Failed to start server:', err);
    fastify.log.error('Failed to start server:', err);
    process.exit(1);
  }
}

// Export for testing or start directly
if (require.main === module) {
  startServer();
}

module.exports = { fastify, startServer };
