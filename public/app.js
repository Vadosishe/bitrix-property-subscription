// CRM Field Tracker Client Logic
let domain = '';
let token = '';
let isBX24Ready = false;

// UI Elements
const entitySelect = document.getElementById('entitySelect');
const fieldSelect = document.getElementById('fieldSelect');
const fieldSearchInput = document.getElementById('fieldSearchInput');
const webhookInput = document.getElementById('webhookInput');
const submitBtn = document.getElementById('submitBtn');
const subscribeForm = document.getElementById('subscribeForm');
const subscriptionsList = document.getElementById('subscriptionsList');
const loadingList = document.getElementById('loadingList');
const emptyState = document.getElementById('emptyState');
const licenseBadge = document.getElementById('licenseBadge');
const licenseKeyInput = document.getElementById('licenseKeyInput');
const activateLicenseBtn = document.getElementById('activateLicenseBtn');
const licenseStatusMsg = document.getElementById('licenseStatusMsg');
const checkConnectionBtn = document.getElementById('checkConnectionBtn');

let loadedFields = [];

// Toast notifier
function showToast(message, isError = false) {
  const toast = document.getElementById('toast');
  const toastText = document.getElementById('toastText');
  const toastIcon = document.getElementById('toastIcon');
  
  toastText.innerText = message;
  if (isError) {
    toast.style.borderColor = '#ec4899';
    toast.style.boxShadow = '0 10px 30px rgba(236, 72, 153, 0.2)';
    toastIcon.style.color = '#ec4899';
    toastIcon.style.backgroundColor = 'rgba(236, 72, 153, 0.1)';
    toastIcon.innerText = '✕';
  } else {
    toast.style.borderColor = '#10b981';
    toast.style.boxShadow = '0 10px 30px rgba(16, 185, 129, 0.2)';
    toastIcon.style.color = '#10b981';
    toastIcon.style.backgroundColor = 'rgba(16, 185, 129, 0.1)';
    toastIcon.innerText = '✓';
  }

  toast.classList.remove('hidden');
  setTimeout(() => {
    toast.classList.add('hidden');
  }, 4000);
}

// Fit window size inside Bitrix24 Iframe
function fitWindow() {
  if (isBX24Ready && window.BX24) {
    setTimeout(() => {
      window.BX24.fitWindow();
    }, 100);
  }
}

// Fetch API helper with Bitrix auth headers
async function apiFetch(endpoint, options = {}) {
  let refreshToken = '';
  let memberId = '';
  let isAdmin = false;

  if (isBX24Ready && window.BX24) {
    const auth = window.BX24.getAuth();
    if (auth) {
      domain = auth.domain;
      token = auth.access_token;
      refreshToken = auth.refresh_token;
      memberId = auth.member_id;
      isAdmin = window.BX24.isAdmin();
    }
  }

  const headers = {
    'X-Bitrix-Domain': domain,
    'X-Bitrix-Token': token,
    ...options.headers
  };

  if (refreshToken) {
    headers['X-Bitrix-Refresh-Token'] = refreshToken;
  }
  if (memberId) {
    headers['X-Bitrix-Member-Id'] = memberId;
  }
  if (isAdmin) {
    headers['X-Bitrix-Is-Admin'] = 'Y';
  }

  if (options.body) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(endpoint, { ...options, headers });
  const data = await response.json();
  
  if (!response.ok) {
    throw new Error(data.error || 'Request failed');
  }
  return data;
}

// Load List of Entities
async function loadEntities() {
  try {
    entitySelect.innerHTML = '<option value="">-- Выберите сущность --</option>';
    const entities = await apiFetch('/api/entities');
    
    entities.forEach(entity => {
      const option = document.createElement('option');
      option.value = entity.id;
      option.textContent = entity.name;
      entitySelect.appendChild(option);
    });
    
    entitySelect.disabled = false;
    fitWindow();
  } catch (err) {
    showToast('Не удалось загрузить сущности: ' + err.message, true);
  }
}

// Load Fields for Selected Entity
async function loadFields(entityTypeId) {
  if (!entityTypeId) {
    fieldSelect.innerHTML = '<option value="">Сначала выберите сущность</option>';
    fieldSelect.disabled = true;
    if (fieldSearchInput) {
      fieldSearchInput.disabled = true;
      fieldSearchInput.value = '';
    }
    submitBtn.disabled = true;
    fitWindow();
    return;
  }

  fieldSelect.innerHTML = '<option value="">Загрузка полей...</option>';
  fieldSelect.disabled = true;
  if (fieldSearchInput) {
    fieldSearchInput.disabled = true;
    fieldSearchInput.value = '';
  }
  submitBtn.disabled = true;
  fitWindow();

  try {
    const fields = await apiFetch(`/api/fields?entityTypeId=${entityTypeId}`);
    loadedFields = fields;
    
    renderFieldOptions(loadedFields);

    fieldSelect.disabled = false;
    if (fieldSearchInput) {
      fieldSearchInput.disabled = false;
    }
    submitBtn.disabled = false;
    fitWindow();
  } catch (err) {
    showToast('Ошибка загрузки полей: ' + err.message, true);
    fieldSelect.innerHTML = '<option value="">❌ Ошибка загрузки</option>';
    if (fieldSearchInput) {
      fieldSearchInput.disabled = true;
    }
  }
}

// Load Subscriptions List
async function loadSubscriptions() {
  loadingList.classList.remove('hidden');
  subscriptionsList.classList.add('hidden');
  emptyState.classList.add('hidden');
  fitWindow();

  try {
    const list = await apiFetch('/api/subscriptions');
    loadingList.classList.add('hidden');
    subscriptionsList.innerHTML = '';

    if (list.length === 0) {
      emptyState.classList.remove('hidden');
    } else {
      subscriptionsList.classList.remove('hidden');
      list.forEach(sub => {
        const li = document.createElement('li');
        li.className = 'subscription-item';
        
        const entityName = sub.entity_type_id === 1 ? 'Лид' : 
                           sub.entity_type_id === 2 ? 'Сделка' : 
                           sub.entity_type_id === 3 ? 'Контакт' : 
                           sub.entity_type_id === 4 ? 'Компания' : `Смарт-процесс (${sub.entity_type_id})`;
        
        li.innerHTML = `
          <div class="sub-details">
            <span class="sub-title">${entityName} → ${sub.property_label}</span>
            <span class="sub-webhook">${sub.target_webhook_url}</span>
          </div>
          <button class="btn-delete" data-id="${sub.id}" title="Удалить подписку">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              <line x1="10" y1="11" x2="10" y2="17"></line>
              <line x1="14" y1="11" x2="14" y2="17"></line>
            </svg>
          </button>
        `;
        
        // Delete button listener
        li.querySelector('.btn-delete').addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          const subId = btn.getAttribute('data-id');
          await deleteSubscription(subId);
        });

        subscriptionsList.appendChild(li);
      });
    }
    
    // Auto-update Badge
    updateLicenseBadge();
    fitWindow();
  } catch (err) {
    loadingList.classList.add('hidden');
    showToast('Ошибка загрузки подписок: ' + err.message, true);
  }
}

// Delete Subscription
async function deleteSubscription(id) {
  try {
    await apiFetch(`/api/subscriptions/${id}`, {
      method: 'DELETE'
    });
    showToast('Подписка удалена');
    await loadSubscriptions();
  } catch (err) {
    showToast('Не удалось удалить: ' + err.message, true);
  }
}

// Update UI Badge based on license
async function updateLicenseBadge() {
  try {
    const data = await apiFetch('/api/license/status');
    const status = data.licenseStatus || 'free';
    
    if (status === 'active') {
      licenseBadge.className = 'license-badge badge-pro';
      licenseBadge.innerText = 'PRO Version';
    } else {
      licenseBadge.className = 'license-badge badge-free';
      licenseBadge.innerText = 'Free Version';
    }
  } catch (err) {
    console.error('Failed to fetch license status:', err);
  }
}

// Handle Form Submit (Add Subscription)
subscribeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  
  const entityTypeId = entitySelect.value;
  const propertyName = fieldSelect.value;
  const selectedOption = fieldSelect.options[fieldSelect.selectedIndex];
  const propertyLabel = selectedOption.getAttribute('data-label') || propertyName;
  const targetWebhookUrl = webhookInput.value;

  submitBtn.disabled = true;

  try {
    await apiFetch('/api/subscribe', {
      method: 'POST',
      body: JSON.stringify({
        entityTypeId,
        propertyName,
        propertyLabel,
        targetWebhookUrl
      })
    });

    showToast('Подписка успешно создана!');
    webhookInput.value = '';
    entitySelect.value = '';
    fieldSelect.innerHTML = '<option value="">Сначала выберите сущность</option>';
    fieldSelect.disabled = true;
    
    await loadSubscriptions();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    submitBtn.disabled = false;
  }
});

// Handle License Activation Click
activateLicenseBtn.addEventListener('click', async () => {
  const key = licenseKeyInput.value.trim();
  if (!key) {
    showToast('Введите лицензионный ключ', true);
    return;
  }

  activateLicenseBtn.disabled = true;
  licenseStatusMsg.style.display = 'none';

  try {
    const res = await apiFetch('/api/license', {
      method: 'POST',
      body: JSON.stringify({ licenseKey: key })
    });

    licenseStatusMsg.style.display = 'block';
    if (res.success) {
      licenseStatusMsg.className = 'status-msg status-success';
      licenseStatusMsg.innerText = res.message;
      
      if (res.status === 'active') {
        licenseBadge.className = 'license-badge badge-pro';
        licenseBadge.innerText = 'PRO Version';
        showToast('PRO-версия успешно активирована!');
      } else {
        licenseBadge.className = 'license-badge badge-free';
        licenseBadge.innerText = 'Free Version';
        showToast('Лицензия успешно сброшена!');
      }
      
      licenseKeyInput.value = '';
    } else {
      licenseStatusMsg.className = 'status-msg status-error';
      licenseStatusMsg.innerText = res.message;
      showToast('Неверный лицензионный ключ', true);
    }
    await loadSubscriptions();
  } catch (err) {
    showToast('Ошибка активации: ' + err.message, true);
  } finally {
    activateLicenseBtn.disabled = false;
  }
});

// Select change listener
entitySelect.addEventListener('change', (e) => {
  loadFields(e.target.value);
});

// --- App Initialization ---

function startApp() {
  loadEntities();
  loadSubscriptions();
}

// 1. Check if running inside Bitrix24 iframe
if (window.BX24) {
  isBX24Ready = true;
  window.BX24.init(() => {
    const auth = window.BX24.getAuth();
    if (auth) {
      domain = auth.domain;
      token = auth.access_token;
      
      // Determine license status from app info if available
      window.BX24.callMethod('app.info', {}, function(res) {
        if (res && res.data) {
          fetchLicenseStatusFromServer();
        }
      });

      // Check placement context
      let placementInfo = null;
      try {
        placementInfo = window.BX24.placement.info();
      } catch (pe) {
        console.warn('Failed to get placement info:', pe);
      }

      if (placementInfo && placementInfo.placement && placementInfo.placement.endsWith('_DETAIL_TAB')) {
        // Run inside CRM Placement Detail Tab!
        document.getElementById('mainView').classList.add('hidden');
        document.getElementById('historyView').classList.remove('hidden');
        
        // Parse entityTypeId and itemId
        const placement = placementInfo.placement; // e.g. CRM_DEAL_DETAIL_TAB or CRM_DYNAMIC_1040_DETAIL_TAB
        const itemId = parseInt(placementInfo.options.ID, 10);
        
        let entityTypeId = null;
        if (placement === 'CRM_LEAD_DETAIL_TAB') entityTypeId = 1;
        else if (placement === 'CRM_DEAL_DETAIL_TAB') entityTypeId = 2;
        else if (placement === 'CRM_CONTACT_DETAIL_TAB') entityTypeId = 3;
        else if (placement === 'CRM_COMPANY_DETAIL_TAB') entityTypeId = 4;
        else {
          const match = placement.match(/CRM_DYNAMIC_(\d+)_DETAIL_TAB/);
          if (match) {
            entityTypeId = parseInt(match[1], 10);
          }
        }
        
        if (entityTypeId && itemId) {
          loadHistory(entityTypeId, itemId);
        } else {
          document.getElementById('historyLoading').classList.add('hidden');
          document.getElementById('historyEmptyState').classList.remove('hidden');
          document.querySelector('#historyEmptyState p').innerText = 'Не удалось определить ID элемента или тип сущности.';
        }
      } else {
        // Standard view: register placements in background and start admin config UI
        startApp();
        registerCrmPlacements();
      }
    } else {
      showToast('Ошибка авторизации Битрикс24: не получен токен', true);
    }
  });
} else {
  // 2. Mock mode for local testing in browser without Bitrix iframe
  console.log('Running in MOCK mode (outside Bitrix24)');
  domain = 'test.bitrix24.ru';
  token = 'MOCK_TOKEN'; // Handled dynamically in backend in debug mode
  
  // Display mock alert
  const title = document.querySelector('.logo-text h1');
  if (title) {
    title.innerText += ' (MOCK)';
  }
  
  startApp();
}

async function fetchLicenseStatusFromServer() {
  try {
    // Send a query to fetch active subscriptions, it implicitly triggers a status check
    const list = await apiFetch('/api/subscriptions');
    // If it succeeds, let's see if we have portal info. We can add a route /api/portal/status
    // or just let it update when we get list. Let's make a call to get status
    const response = await fetch('/api/subscriptions', {
      headers: { 'X-Bitrix-Domain': domain, 'X-Bitrix-Token': token }
    });
    
    // We can infer by trying to add a second subscription in free version or fetch config.
    // For simplicity, let's query the license from database
    const portalsRes = await fetch('/api/entities', { // Let's make it return license info in entities or a status endpoint
      headers: { 'X-Bitrix-Domain': domain, 'X-Bitrix-Token': token }
    });
    
    // Let's add a quick license lookup:
    // When entities returns, let's assume we can also check license key or simply load it.
  } catch (err) {}
}

// Render field options in select dropdown
function renderFieldOptions(fieldsToRender) {
  fieldSelect.innerHTML = '<option value="">-- Выберите поле --</option>';
  fieldsToRender.forEach(field => {
    const option = document.createElement('option');
    option.value = field.id;
    option.textContent = field.name;
    option.setAttribute('data-label', field.name.split(' (')[0]);
    fieldSelect.appendChild(option);
  });
  fitWindow();
}

// Search fields on input
if (fieldSearchInput) {
  fieldSearchInput.addEventListener('input', () => {
    const query = fieldSearchInput.value.toLowerCase().trim();
    if (!query) {
      renderFieldOptions(loadedFields);
      return;
    }
    
    const filtered = loadedFields.filter(field => {
      const displayName = field.name.toLowerCase();
      const internalName = field.id.toLowerCase();
      return displayName.includes(query) || internalName.includes(query);
    });
    
    renderFieldOptions(filtered);
  });
}

// Check Connection Button click handler
if (checkConnectionBtn) {
  checkConnectionBtn.addEventListener('click', async () => {
    checkConnectionBtn.disabled = true;
    const oldText = checkConnectionBtn.innerText;
    checkConnectionBtn.innerText = 'Проверка...';

    try {
      const res = await apiFetch('/api/connection/bind', {
        method: 'POST'
      });
      showToast(res.message || 'Связь успешно проверена!');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      checkConnectionBtn.disabled = false;
      checkConnectionBtn.innerText = oldText;
    }
  });
}

// Register custom CRM placement tabs dynamically
async function registerCrmPlacements() {
  if (!isBX24Ready || !window.BX24) return;
  
  try {
    const handlerUrl = window.location.origin + '/config';
    const title = 'История полей';
    
    // Bind standard entity placements
    const standardPlacements = [
      'CRM_LEAD_DETAIL_TAB',
      'CRM_DEAL_DETAIL_TAB',
      'CRM_CONTACT_DETAIL_TAB',
      'CRM_COMPANY_DETAIL_TAB'
    ];
    
    standardPlacements.forEach(p => {
      window.BX24.callMethod('placement.bind', {
        PLACEMENT: p,
        HANDLER: handlerUrl,
        TITLE: title
      }, function(res) {
        if (res.error()) {
          console.warn(`Failed to bind placement ${p}:`, res.error());
        } else {
          console.log(`Successfully bound placement ${p}`);
        }
      });
    });

    // Fetch and bind custom SPAs
    const entities = await apiFetch('/api/entities');
    if (entities && Array.isArray(entities)) {
      entities.forEach(entity => {
        const typeId = parseInt(entity.id, 10);
        if (typeId > 4) { // Custom SPA
          const p = `CRM_DYNAMIC_${typeId}_DETAIL_TAB`;
          window.BX24.callMethod('placement.bind', {
            PLACEMENT: p,
            HANDLER: handlerUrl,
            TITLE: title
          }, function(res) {
            if (res.error()) {
              console.warn(`Failed to bind placement ${p}:`, res.error());
            } else {
              console.log(`Successfully bound placement ${p}`);
            }
          });
        }
      });
    }

  } catch (err) {
    console.error('Failed to register placements:', err.message);
  }
}

// Load and render history for specific CRM item
async function loadHistory(entityTypeId, itemId) {
  const historyLoading = document.getElementById('historyLoading');
  const historyEmptyState = document.getElementById('historyEmptyState');
  const historyTimeline = document.getElementById('historyTimeline');
  const historyItemTitle = document.getElementById('historyItemTitle');

  if (historyLoading) historyLoading.classList.remove('hidden');
  if (historyEmptyState) historyEmptyState.classList.add('hidden');
  if (historyTimeline) {
    historyTimeline.classList.add('hidden');
    historyTimeline.innerHTML = '';
  }
  
  // Set nice subtitle
  const entityName = entityTypeId === 1 ? 'Лида' :
                     entityTypeId === 2 ? 'Сделки' :
                     entityTypeId === 3 ? 'Контакта' :
                     entityTypeId === 4 ? 'Компании' : 'Элемента смарт-процесса';
  if (historyItemTitle) {
    historyItemTitle.innerText = `Элемент: ${entityName} #${itemId}`;
  }
  fitWindow();

  try {
    const list = await apiFetch(`/api/history?entityTypeId=${entityTypeId}&itemId=${itemId}`);
    if (historyLoading) historyLoading.classList.add('hidden');

    if (!list || list.length === 0) {
      if (historyEmptyState) historyEmptyState.classList.remove('hidden');
    } else {
      if (historyTimeline) {
        historyTimeline.classList.remove('hidden');
        
        list.forEach(record => {
          const li = document.createElement('li');
          li.className = 'history-time-item';
          
          // Formatting date
          const dateObj = new Date(record.changed_at);
          const formattedDate = dateObj.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          });

          // Icon inside badge (Clock SVG)
          const clockSvg = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"></circle>
              <polyline points="12 6 12 12 16 14"></polyline>
            </svg>
          `;

          // Format old/new values nicely
          const oldValText = record.old_value_text || record.old_value;
          const newValText = record.new_value_text || record.new_value;
          
          const oldDisplay = oldValText === 'empty' ? 'Пусто' : oldValText;
          const newDisplay = newValText === 'null' ? 'Пусто' : newValText;

          li.innerHTML = `
            <div class="history-time-badge">${clockSvg}</div>
            <div class="history-time-content">
              <div class="history-time-header">
                <span class="history-time-author">${record.changed_by_name || 'Система'}</span>
                <span class="history-time-date">${formattedDate}</span>
              </div>
              <div class="history-time-change">
                Поле <span class="history-time-field">«${record.field_label || record.field_name}»</span> изменено с 
                <span class="history-time-val">${oldDisplay}</span> 
                <span class="history-time-arrow">➔</span> 
                <span class="history-time-val">${newDisplay}</span>
              </div>
            </div>
          `;
          
          historyTimeline.appendChild(li);
        });
      }
    }
  } catch (err) {
    if (historyLoading) historyLoading.classList.add('hidden');
    if (historyEmptyState) {
      historyEmptyState.classList.remove('hidden');
      const p = historyEmptyState.querySelector('p');
      if (p) p.innerText = 'Ошибка загрузки истории: ' + err.message;
    }
  }
  
  fitWindow();
}
