const axios = require('axios');
const { dbQuery } = require('./db');

const CLIENT_ID = process.env.BITRIX_CLIENT_ID;
const CLIENT_SECRET = process.env.BITRIX_CLIENT_SECRET;

// Helper to identify Smart Processes (SPAs start from 150, standard entities are 1-4)
const isSPA = (id) => ![1, 2, 3, 4].includes(parseInt(id, 10));

const spaInfoCache = {}; // Memory cache for dynamic SPA info

// Asynchronous helper to resolve sequential SPA IDs and format info correctly
async function resolveEntityInfo(domain, entityTypeId) {
  const map = {
    1: { prefix: 'crm.lead', entityId: 'CRM_LEAD', hashField: 'UF_CRM_SMART_HASH' },
    2: { prefix: 'crm.deal', entityId: 'CRM_DEAL', hashField: 'UF_CRM_SMART_HASH' },
    3: { prefix: 'crm.contact', entityId: 'CRM_CONTACT', hashField: 'UF_CRM_SMART_HASH' },
    4: { prefix: 'crm.company', entityId: 'CRM_COMPANY', hashField: 'UF_CRM_SMART_HASH' }
  };

  const idInt = parseInt(entityTypeId, 10);
  if (map[idInt]) {
    return map[idInt];
  }

  const cacheKey = `${domain}:${idInt}`;
  if (spaInfoCache[cacheKey]) {
    return spaInfoCache[cacheKey];
  }

  try {
    const res = await callMethod(domain, 'crm.type.list');
    if (res.result && res.result.types) {
      const t = res.result.types.find(type => type.entityTypeId === idInt);
      if (t) {
        const info = {
          prefix: 'crm.item',
          entityId: `CRM_${t.id}`,
          hashField: `UF_CRM_${t.id}_SMART_HASH`
        };
        spaInfoCache[cacheKey] = info;
        console.log(`[SPA INFO] Resolved entityTypeId ${idInt} -> sequential ID ${t.id} (entityId: ${info.entityId}, hashField: ${info.hashField})`);
        return info;
      }
    }
  } catch (err) {
    console.error(`Failed to resolve SPA entity info for ${idInt} on ${domain}:`, err.message);
  }

  // Fallback
  return {
    prefix: 'crm.item',
    entityId: `CRM_${idInt}`,
    hashField: `UF_CRM_${idInt}_SMART_HASH`
  };
}

// Helper to get OAuth URL based on portal domain zone
function getOAuthUrl(domain) {
  const isRuOrBy = domain.endsWith('.ru') || domain.endsWith('.by');
  return isRuOrBy ? 'https://oauth.bitrix.info/oauth/token/' : 'https://oauth.bitrix24.tech/oauth/token/';
}

// Refresh access token
async function refreshPortalToken(portal) {
  try {
    const oauthUrl = getOAuthUrl(portal.domain);
    console.log(`Refreshing token for domain: ${portal.domain} using ${oauthUrl}`);
    const response = await axios.post(oauthUrl, null, {
      params: {
        grant_type: 'refresh_token',
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        refresh_token: portal.refresh_token
      }
    });

    if (response.data && response.data.access_token) {
      const { access_token, refresh_token, member_id } = response.data;
      await dbQuery.savePortal(portal.domain, member_id, access_token, refresh_token);
      console.log(`Token refreshed successfully for ${portal.domain}`);
      return access_token;
    } else {
      throw new Error('No access token returned in refresh response');
    }
  } catch (error) {
    console.error(`Failed to refresh token for ${portal.domain}:`, error.message);
    throw error;
  }
}

// Helper to pause execution
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Generic REST API call with automatic rate-limit retries and OAuth token refreshes
async function callMethod(domain, method, params = {}, retryCount = 0) {
  let portal = await dbQuery.getPortal(domain);
  if (!portal) {
    throw new Error(`Portal ${domain} not found in database`);
  }

  const makeRequest = async (token) => {
    const url = `https://${domain}/rest/${method}.json`;
    const body = {
      ...params,
      auth: token
    };
    return await axios.post(url, body);
  };

  try {
    const response = await makeRequest(portal.access_token);
    
    // Check if response contains a rate limiting error even with HTTP 200
    if (response.data && response.data.error === 'QUERY_LIMIT_EXCEEDED') {
      if (retryCount < 5) {
        const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 500;
        console.warn(`[RATE LIMIT] Hit QUERY_LIMIT_EXCEEDED for ${domain} on ${method}. Retrying in ${Math.round(delay)}ms (Attempt ${retryCount + 1}/5)...`);
        await sleep(delay);
        return await callMethod(domain, method, params, retryCount + 1);
      }
      throw new Error(`Bitrix24 rate limit exceeded (QUERY_LIMIT_EXCEEDED) on ${method} after 5 retries.`);
    }

    return response.data;
  } catch (error) {
    const status = error.response?.status;
    const errorData = error.response?.data;
    
    // Check if error is due to rate limits (HTTP 503, 429, or specific rate limit error code)
    const isRateLimit = status === 503 || status === 429 || 
                        (errorData && (errorData.error === 'QUERY_LIMIT_EXCEEDED' || errorData.error === 'OPERATION_TIME_LIMIT'));
                        
    if (isRateLimit) {
      if (retryCount < 5) {
        const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 500;
        console.warn(`[RATE LIMIT] HTTP ${status} / error "${errorData?.error}" for ${domain} on ${method}. Retrying in ${Math.round(delay)}ms (Attempt ${retryCount + 1}/5)...`);
        await sleep(delay);
        return await callMethod(domain, method, params, retryCount + 1);
      }
      throw new Error(`Bitrix24 rate limit exceeded (HTTP ${status}) on ${method} after 5 retries: ${errorData?.error_description || error.message}`);
    }

    // Check if error is due to expired token
    const isExpired = status === 401 || 
                      (errorData && (errorData.error === 'expired_token' || errorData.error === 'invalid_token'));

    if (isExpired) {
      try {
        const newAccessToken = await refreshPortalToken(portal);
        // Retry with new token
        const retryResponse = await makeRequest(newAccessToken);
        
        // Double check rate limit on retry response
        if (retryResponse.data && retryResponse.data.error === 'QUERY_LIMIT_EXCEEDED') {
          if (retryCount < 5) {
            const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 500;
            await sleep(delay);
            return await callMethod(domain, method, params, retryCount + 1);
          }
          throw new Error(`Bitrix24 rate limit exceeded (QUERY_LIMIT_EXCEEDED) on ${method} after 5 retries.`);
        }
        
        return retryResponse.data;
      } catch (refreshErr) {
        // If refresh or retry hit rate limits, pass them to rate limit retry mechanism
        if (refreshErr.response?.status === 503 || refreshErr.response?.status === 429) {
          if (retryCount < 5) {
            const delay = Math.pow(2, retryCount) * 1000 + Math.random() * 500;
            await sleep(delay);
            return await callMethod(domain, method, params, retryCount + 1);
          }
        }
        throw new Error(`Token refresh failed and API call retry failed: ${refreshErr.message}`);
      }
    }
    if (errorData && errorData.error_description) {
      throw new Error(errorData.error_description);
    }
    throw error;
  }
}

const bitrixApi = {
  callMethod,

  // Get list of standard + smart process entities
  getEntityTypes: async (domain) => {
    const types = [
      { id: 1, name: 'Лид (Lead)' },
      { id: 2, name: 'Сделка (Deal)' },
      { id: 3, name: 'Контакт (Contact)' },
      { id: 4, name: 'Компания (Company)' }
    ];

    try {
      const res = await callMethod(domain, 'crm.type.list');
      if (res.result && res.result.types) {
        res.result.types.forEach(t => {
          types.push({
            id: t.entityTypeId,
            name: `${t.title} [SPA]`
          });
        });
      }
    } catch (e) {
      console.warn(`Could not fetch custom types for ${domain}:`, e.message);
    }
    return types;
  },

  // Get field list of a specific entity type
  getEntityFields: async (domain, entityTypeId) => {
    const info = await resolveEntityInfo(domain, entityTypeId);
    let method;
    let params = {};

    if (isSPA(entityTypeId)) {
      method = 'crm.item.fields';
      params = { entityTypeId };
    } else {
      method = `${info.prefix}.fields`;
    }

    const res = await callMethod(domain, method, params);
    const rawFields = res.result?.fields || res.result || {};
    const formattedFields = [];

    for (const key in rawFields) {
      const field = rawFields[key];
      const label = field.title || field.formLabel || field.listLabel || key;
      const systemName = field.upperName || key;

      formattedFields.push({
        id: systemName,           // e.g. UF_CRM_... or STAGE_ID
        searchKey: key,          // lowerCase key (e.g. stageId, ufCrm...)
        name: `${label} (${systemName})`,
        type: field.type || 'string',
        items: field.items || null // Include options if available
      });
    }

    // Sort alphabetically
    formattedFields.sort((a, b) => a.name.localeCompare(b.name));
    return formattedFields;
  },

  // Check if SMART_HASH field exists; if not, create it
  ensureHashFieldCreated: async (domain, entityTypeId) => {
    const info = await resolveEntityInfo(domain, entityTypeId);
    
    // Check if field exists
    try {
      const fields = await bitrixApi.getEntityFields(domain, entityTypeId);
      const exists = fields.some(f => f.id === info.hashField);
      if (exists) {
        console.log(`Hash field ${info.hashField} already exists on ${domain} for type ${entityTypeId}`);
        return true;
      }
    } catch (e) {
      console.error(`Error checking hash field existence:`, e.message);
    }

    // Create field
    const label = 'System Change Hash';
    console.log(`Creating hash field ${info.hashField} on ${domain} for type ${entityTypeId}...`);

    if (isSPA(entityTypeId)) {
      // Smart process uses userfieldconfig.add
      await callMethod(domain, 'userfieldconfig.add', {
        moduleId: 'crm',
        field: {
          entityId: info.entityId,
          fieldName: info.hashField,
          userTypeId: 'string',
          editFormLabel: { ru: label, en: label },
          listColumnLabel: { ru: label, en: label }
        }
      });
    } else {
      // Native entities use crm.*.userfield.add
      const addMethod = `${info.prefix}.userfield.add`;
      await callMethod(domain, addMethod, {
        fields: {
          FIELD_NAME: 'SMART_HASH',
          USER_TYPE_ID: 'string',
          XML_ID: 'BTV_SMART_HASH',
          EDIT_FORM_LABEL: label,
          LIST_COLUMN_LABEL: label
        }
      });
    }

    console.log(`Hash field ${info.hashField} successfully created on ${domain}`);
    return true;
  },

  // Cache display options/labels for list/dropdown fields
  cacheFieldOptions: async (domain, entityTypeId, propertyName) => {
    try {
      const propUpper = propertyName.toUpperCase();
      console.log(`Caching options for field ${propUpper} on ${domain}...`);

      // Clear existing cache first
      await dbQuery.clearListOptions(domain, entityTypeId, propertyName);

      // Check if it's a custom field (usually starting with UF_)
      if (propUpper.startsWith('UF_')) {
        const fields = await bitrixApi.getEntityFields(domain, entityTypeId);
        const targetField = fields.find(f => f.id === propUpper);
        
        if (targetField && targetField.items && Array.isArray(targetField.items)) {
          for (const item of targetField.items) {
            // Bitrix custom field item keys are usually ID / VALUE or xmlId
            const id = item.ID || item.id || item.XML_ID;
            const value = item.VALUE || item.value || item.name;
            if (id && value) {
              await dbQuery.saveListOption(domain, entityTypeId, propertyName, String(id), String(value));
            }
          }
          console.log(`Cached ${targetField.items.length} custom field items.`);
        }
      } else {
        // System dropdown field (STAGE_ID, SOURCE_ID, COMPANY_TYPE, etc.)
        // We call crm.status.list. We can filter or pull all and parse.
        const res = await callMethod(domain, 'crm.status.list');
        if (res.result && Array.isArray(res.result)) {
          let entityIdFilter = '';
          
          if (propUpper === 'SOURCE_ID') entityIdFilter = 'SOURCE';
          else if (propUpper === 'COMPANY_TYPE') entityIdFilter = 'COMPANY_TYPE';
          else if (propUpper === 'INDUSTRY') entityIdFilter = 'INDUSTRY';
          else if (propUpper === 'EMPLOYEES') entityIdFilter = 'EMPLOYEES';
          else if (propUpper === 'STAGE_ID') {
            if (entityTypeId === 1) entityIdFilter = 'STATUS'; // Lead stages
            else if (entityTypeId === 2) entityIdFilter = 'DEAL_STAGE'; // Deal stages
            // Note: SPA stages have dynamic entity ids, which we'll match dynamically below
          }

          let matchCount = 0;
          for (const status of res.result) {
            let isMatch = false;

            if (entityIdFilter) {
              // Exact entity status type match
              isMatch = status.ENTITY_ID === entityIdFilter;
            } else if (propUpper === 'STAGE_ID' && isSPA(entityTypeId)) {
              // Smart process stages match ENTITY_ID format: "DYNAMIC_{entityTypeId}_STAGE_{categoryId}"
              isMatch = status.ENTITY_ID && status.ENTITY_ID.startsWith(`DYNAMIC_${entityTypeId}_STAGE`);
            }

            if (isMatch) {
              await dbQuery.saveListOption(
                domain,
                entityTypeId,
                propertyName,
                String(status.STATUS_ID),
                String(status.NAME)
              );
              matchCount++;
            }
          }
          console.log(`Cached ${matchCount} system status/stage items for ${propUpper}.`);
        }
      }
    } catch (err) {
      console.error(`Failed to cache options for field ${propertyName}:`, err.message);
    }
  },

  // Fetch a CRM item details
  getItem: async (domain, entityTypeId, id) => {
    const info = await resolveEntityInfo(domain, entityTypeId);
    let method;
    let params = { id };

    if (isSPA(entityTypeId)) {
      method = 'crm.item.get';
      params = { entityTypeId, id, useOriginalUfNames: 'Y' };
    } else {
      method = `${info.prefix}.get`;
    }

    const res = await callMethod(domain, method, params);
    // Standard response can have item wrapped in 'item' key for SPA
    return res.result?.item || res.result || {};
  },

  // Update a CRM item hash
  updateItemHash: async (domain, entityTypeId, id, hashValue) => {
    const info = await resolveEntityInfo(domain, entityTypeId);
    let method;
    let params = { id };

    if (isSPA(entityTypeId)) {
      method = 'crm.item.update';
      params = {
        entityTypeId,
        id,
        fields: {
          [info.hashField]: hashValue
        }
      };
    } else {
      method = `${info.prefix}.update`;
      params = {
        id,
        fields: {
          [info.hashField]: hashValue
        }
      };
    }

    await callMethod(domain, method, params);
  }
};

module.exports = {
  bitrixApi,
  resolveEntityInfo
};
