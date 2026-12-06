const { redisClient } = require('./redis');
const { dbQuery } = require('./db');
const { bitrixApi, resolveEntityInfo } = require('./bitrix');
const axios = require('axios');

let workerInterval = null;

// Helper to normalize Bitrix API values to strings
function normalizeValue(val) {
  if (val === null || val === undefined || val === '') {
    return 'null';
  }
  if (typeof val === 'object') {
    return JSON.stringify(val);
  }
  return String(val);
}

// Helper to get text labels for list/dropdown IDs
async function resolveValueLabel(domain, entityTypeId, propertyName, valId) {
  if (valId === 'null' || valId === 'empty') {
    return '';
  }
  
  // Try loading from database cache
  let label = await dbQuery.getListOption(domain, entityTypeId, propertyName, valId);
  
  // If not found, but this is a list field, trigger background cache refresh
  const isCustomList = propertyName.toUpperCase().startsWith('UF_');
  const isSystemDropdown = ['SOURCE_ID', 'STAGE_ID', 'COMPANY_TYPE', 'INDUSTRY', 'EMPLOYEES'].includes(propertyName.toUpperCase());
  
  if (!label && (isCustomList || isSystemDropdown)) {
    console.log(`Worker: Cache miss for ${propertyName} value "${valId}". Refreshing cache in background...`);
    // Run cache refresh in background
    bitrixApi.cacheFieldOptions(domain, entityTypeId, propertyName)
      .then(async () => {
        // Try reading again after refresh
        const refreshedLabel = await dbQuery.getListOption(domain, entityTypeId, propertyName, valId);
        if (refreshedLabel) {
          console.log(`Worker: Successfully resolved "${valId}" to "${refreshedLabel}" after cache refresh.`);
        }
      })
      .catch(err => console.error(`Worker: Background cache refresh failed:`, err.message));
  }
  
  return label || '';
}

// Process a single debounced item
async function processItem(domain, entityTypeId, itemId) {
  if (process.env.DEBUG_MODE === 'true') {
    console.log(`[DEBUG] Worker processItem started for domain=${domain}, entityTypeId=${entityTypeId}, itemId=${itemId}`);
  }
  try {
    // 1. Get subscriptions for this portal and entity type
    const subscriptions = await dbQuery.getSubscriptionsByEntity(domain, entityTypeId);
    if (process.env.DEBUG_MODE === 'true') {
      console.log(`[DEBUG] Found ${subscriptions ? subscriptions.length : 0} active subscriptions for domain=${domain}, entityTypeId=${entityTypeId}`);
    }
    if (!subscriptions || subscriptions.length === 0) {
      return;
    }

    // 2. Fetch CRM item details from Bitrix24
    let item;
    try {
      item = await bitrixApi.getItem(domain, entityTypeId, itemId);
      if (process.env.DEBUG_MODE === 'true') {
        console.log(`[DEBUG] Successfully fetched CRM item from Bitrix24:`, JSON.stringify(item));
      }
    } catch (err) {
      console.error(`Worker: failed to fetch item ${itemId} from ${domain}:`, err.message);
      return;
    }

    // Resolve the name of the user who made the change
    let changedById = null;
    let changedByName = 'Пользователь';
    try {
      const modifyByIdRaw = item.updatedBy || item.MODIFY_BY_ID || item.modifyById;
      if (modifyByIdRaw) {
        changedById = parseInt(modifyByIdRaw, 10);
        if (changedById) {
          // Check database name cache
          const cachedName = await dbQuery.getUserCache(domain, changedById);
          if (cachedName) {
            changedByName = cachedName;
          } else {
            // Call API
            const userRes = await bitrixApi.callMethod(domain, 'user.get', { ID: changedById });
            if (userRes.result && userRes.result[0]) {
              const u = userRes.result[0];
              changedByName = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim() || `ID ${changedById}`;
              await dbQuery.saveUserCache(domain, changedById, changedByName);
            }
          }
        }
      }
    } catch (userErr) {
      console.warn(`Worker: Failed to resolve modifier user name for item ${itemId} on ${domain}:`, userErr.message);
    }

    // Convert all item keys to UPPERCASE for casing-insensitive comparison
    const itemUpper = {};
    for (const key in item) {
      itemUpper[key.toUpperCase()] = item[key];
    }

    // 3. Parse existing hash
    const info = await resolveEntityInfo(domain, entityTypeId);
    const currentHashStr = itemUpper[info.hashField.toUpperCase()] || '';
    
    const oldValues = {};
    if (currentHashStr) {
      const pairs = currentHashStr.split(';').filter(p => p.trim());
      for (const pair of pairs) {
        const idx = pair.indexOf(':');
        if (idx !== -1) {
          const k = pair.substring(0, idx).trim().toUpperCase();
          const v = pair.substring(idx + 1).trim();
          oldValues[k] = v;
        }
      }
    }

    // 4. Compare values for each tracked field
    const changes = [];
    const newHashParts = [];

    for (const sub of subscriptions) {
      const propUpper = sub.property_name.toUpperCase();
      const rawVal = itemUpper[propUpper];
      const currentVal = normalizeValue(rawVal);
      const oldVal = oldValues[propUpper]; // Will be undefined if not in hash

      if (process.env.DEBUG_MODE === 'true') {
        console.log(`[DEBUG] Comparing tracked field ${sub.property_name}: oldVal=${oldVal}, newVal=${currentVal} (rawVal=${rawVal})`);
      }

      // Safety check: if both are empty/null, skip
      if (oldVal === undefined && currentVal === 'null') {
        continue;
      }

      // If different, record change
      if (currentVal !== oldVal) {
        // Resolve textual labels from cache (for dropdowns, stages, sources, etc.)
        const oldValStr = oldVal !== undefined ? oldVal : 'empty';
        const oldValueText = await resolveValueLabel(domain, entityTypeId, sub.property_name, oldValStr);
        const newValueText = await resolveValueLabel(domain, entityTypeId, sub.property_name, currentVal);

        const changeObj = {
          field: sub.property_name,
          fieldLabel: sub.property_label,
          oldValue: oldValStr,
          newValue: currentVal,
          subscription: sub
        };

        if (oldValueText) changeObj.oldValueText = oldValueText;
        if (newValueText) changeObj.newValueText = newValueText;

        if (process.env.DEBUG_MODE === 'true') {
          console.log(`[DEBUG] Change detected! field=${sub.property_name}, oldVal=${oldValStr} (${oldValueText || 'no label'}), newVal=${currentVal} (${newValueText || 'no label'})`);
        }

        changes.push(changeObj);

        // Write change to field_history
        try {
          await dbQuery.addHistoryRecord(
            domain,
            entityTypeId,
            itemId,
            sub.property_name,
            sub.property_label,
            oldValStr,
            oldValueText || '',
            currentVal,
            newValueText || '',
            changedById,
            changedByName
          );
        } catch (historyErr) {
          console.error(`Worker: Failed to save change history record for ${sub.property_name} of item ${itemId}:`, historyErr.message);
        }
      }

      // Keep tracking non-null values in new hash
      if (currentVal !== 'null') {
        newHashParts.push(`${propUpper}:${currentVal}`);
      }
    }

    // 5. If changes exist, update hash and fire webhooks
    const newHashStr = newHashParts.join(';');
    const hashChanged = newHashStr !== currentHashStr;

    if (process.env.DEBUG_MODE === 'true') {
      console.log(`[DEBUG] Comparison finished. hashChanged=${hashChanged}, changesCount=${changes.length}, newHash=${newHashStr}, currentHash=${currentHashStr}`);
    }

    if (changes.length > 0) {
      console.log(`Worker: detected ${changes.length} changes for item ${itemId} on ${domain}`);

      // A. Update the hash field in Bitrix24
      if (hashChanged) {
        try {
          await bitrixApi.updateItemHash(domain, entityTypeId, itemId, newHashStr);
        } catch (err) {
          console.error(`Worker: failed to update hash for item ${itemId} on ${domain}:`, err.message);
          // Continue anyway to send the webhooks, as we detected the change
        }
      }

      // B. Group changes by target webhook URL
      const webhookGroups = {};
      for (const change of changes) {
        const url = change.subscription.target_webhook_url;
        if (!webhookGroups[url]) {
          webhookGroups[url] = [];
        }
        
        const payloadChangeItem = {
          field: change.field,
          fieldLabel: change.fieldLabel,
          oldValue: change.oldValue,
          oldValueText: change.oldValueText || '',
          newValue: change.newValue,
          newValueText: change.newValueText || ''
        };

        webhookGroups[url].push(payloadChangeItem);
      }

      // C. Send POST requests to target webhooks
      const entityName = entityTypeId === 1 ? 'LEAD' : 
                         entityTypeId === 2 ? 'DEAL' :
                         entityTypeId === 3 ? 'CONTACT' :
                         entityTypeId === 4 ? 'COMPANY' : `SPA_${entityTypeId}`;

      // Get portal license status
      const portal = await dbQuery.getPortal(domain);
      const license = portal?.license_status || 'free';

      for (const url in webhookGroups) {
        if (license === 'free') {
          const dailyCount = await redisClient.incrementDailyCount(domain);
          if (dailyCount > 100) {
            console.log(`Worker: webhook to ${url} dropped for free portal ${domain} (daily limit of 100 exceeded)`);
            await dbQuery.logEvent(domain, 'dropped: daily limit exceeded');
            continue;
          }
        }

        const payload = {
          portal: domain,
          entityType: entityName,
          entityTypeId: entityTypeId,
          entityId: parseInt(itemId, 10),
          changes: webhookGroups[url],
          timestamp: new Date().toISOString()
        };

        try {
          console.log(`Worker: firing webhook to ${url} for ${domain}`);
          await axios.post(url, payload, { timeout: 10000 });
          await dbQuery.logEvent(domain, 'success');
        } catch (webhookErr) {
          console.error(`Worker: failed to fire webhook to ${url}:`, webhookErr.message);
          await dbQuery.logEvent(domain, `error: ${webhookErr.message}`);
        }
      }
    } else if (hashChanged) {
      // If only hash changed (but no actual field value change counted in subscriptions)
      // we still update it to prevent loop
      try {
        await bitrixApi.updateItemHash(domain, entityTypeId, itemId, newHashStr);
      } catch (err) {
        console.error(`Worker: failed to update hash for item ${itemId} on ${domain}:`, err.message);
      }
    }

  } catch (err) {
    console.error(`Worker: error processing item ${itemId} on ${domain}:`, err);
  }
}

// Main loop worker task processing logic
async function workerLoop() {
  try {
    const tasks = await redisClient.pullTasks();
    if (tasks.length > 0) {
      for (const task of tasks) {
        const { domain, entityTypeId, itemId, runId } = task;
        
        if (process.env.DEBUG_MODE === 'true') {
          console.log(`[DEBUG] Worker pulled task: domain=${domain}, entityTypeId=${entityTypeId}, itemId=${itemId}, runId=${runId}`);
        }

        // Fast verify if this task runId is still the active one
        const activeRunId = await redisClient.getActiveRunId(domain, entityTypeId, itemId);
        
        if (activeRunId === runId) {
          if (process.env.DEBUG_MODE === 'true') {
            console.log(`[DEBUG] Task activeRunId matches runId (${runId}). Executing processItem...`);
          }
          // No new updates arrived in 5s. Proceed to process!
          await redisClient.clearActive(domain, entityTypeId, itemId);
          
          try {
            await processItem(domain, entityTypeId, itemId);
          } catch (err) {
            console.error('Worker: error in processItem:', err);
          }
          
          // Throttle: sleep 250ms between items to prevent API rate limiting spikes
          await new Promise(resolve => setTimeout(resolve, 250));
        } else {
          // Skip. A newer update was scheduled.
          console.log(`Worker: skipping outdated runId ${runId} for item ${itemId} (active is ${activeRunId})`);
        }
      }
    }
  } catch (err) {
    console.error('Worker: error in poll loop:', err.message);
  } finally {
    // Schedule next polling tick if worker is still active
    if (workerInterval) {
      workerInterval = setTimeout(workerLoop, 1000);
    }
  }
}

// Start polling Redis debounce queue
function startWorker() {
  if (workerInterval) return;

  console.log('Starting background queue worker...');
  // Initialize workerInterval with a dummy timer reference to indicate it's active
  workerInterval = setTimeout(workerLoop, 1000);
}

// Stop polling
function stopWorker() {
  if (workerInterval) {
    clearTimeout(workerInterval);
    workerInterval = null;
    console.log('Stopped background queue worker.');
  }
}

module.exports = {
  startWorker,
  stopWorker,
  processItem // Exported for manual unit tests
};
