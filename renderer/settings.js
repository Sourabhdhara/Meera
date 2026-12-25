const API = 'http://127.0.0.1:3000';
const tabs = document.querySelectorAll('[data-tab]');
const controls = document.querySelectorAll('[data-setting]');
const edited = new Set();
const feedback = document.querySelector('#settings-feedback');
const health = document.querySelector('#health');

async function request(route, options) {
  const response = await fetch(API + route, {
    signal: AbortSignal.timeout(8000),
    ...options,
  });
  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    throw new Error(errBody?.error || `Request failed (${response.status})`);
  }
  return response.json();
}

function post(body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function showFeedback(message, error = false) {
  feedback.textContent = message;
  feedback.classList.toggle('error', error);
  feedback.hidden = !message;
}

function applyAnimationPreference(enabled) {
  document.body.classList.toggle('animations-disabled', enabled === false);
}

async function loadSettings(retries = 8) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const saved = await request('/api/settings');
      for (const control of controls) {
        const key = control.dataset.setting;
        if (edited.has(key)) continue;
        const value = saved[key];
        if (key === 'animations') applyAnimationPreference(value !== false);
        if (control.type === 'checkbox') {
          if (typeof value === 'boolean') control.checked = value;
        } else if (typeof value === (control.type === 'range' ? 'number' : 'string')) {
          control.value = value;
        }
      }
      if (!edited.size) showFeedback('');
      return;
    } catch {
      if (attempt < retries - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  if (!edited.size) showFeedback('Could not load saved settings. Showing defaults.', true);
}

async function loadHealth() {
  health.textContent = 'Checking agent…';
  health.classList.remove('offline');
  try {
    const status = await request('/api/agent-health');
    health.classList.toggle('offline', !status.online);
    health.textContent = status.online
      ? `Agent online · ${status.tool_count ?? 0} tools registered`
      : 'Desktop engine offline';
  } catch {
    health.classList.add('offline');
    health.textContent = 'Could not reach the desktop agent.';
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => {
    const selected = tab.dataset.tab;
    for (const button of tabs) {
      const active = button === tab;
      button.setAttribute('aria-pressed', String(active));
      document.getElementById(button.dataset.tab).hidden = !active;
    }
    document.querySelector('#content').scrollTop = 0;
    if (selected === 'system') {
      void loadHealth();
      void loadLogs();
      void loadSlot3State();
      void loadProceduresScorecard();
      syncLogAutoRefresh();
    } else {
      stopLogAutoRefresh();
    }
  });
}

for (const control of controls) {
  const key = control.dataset.setting;
  control.addEventListener('input', () => edited.add(key));
  control.addEventListener('change', async () => {
    edited.add(key);
    let value = control.value;
    if (control.type === 'checkbox') value = control.checked;
    if (control.type === 'range') value = control.valueAsNumber;

    control.disabled = true;
    try {
      await request('/api/settings', post({ [key]: value }));
      if (key === 'animations') applyAnimationPreference(value);
      showFeedback('Preference saved.');
    } catch {
      showFeedback('Could not save this preference.', true);
    } finally {
      control.disabled = false;
    }
  });
}

async function refreshKeySummary() {
  const summaryEl = document.querySelector('#key-slots-summary');
  const slotsBox = document.querySelector('#vault-slots-list');
  if (!summaryEl) return;
  try {
    const info = await request('/api/config/apikey');
    if (!info.hasApiKey) {
      summaryEl.textContent = 'No API key saved yet.';
      if (slotsBox) slotsBox.hidden = true;
      return;
    }
    const count = Number(info.keyCount || 1);
    summaryEl.textContent = count > 1
      ? `Active: ${count} keys (${info.slots.map((s) => `Slot ${s.index}: ${s.mask}`).join(' · ')})`
      : `Active: 1 shared key (${info.slots?.[0]?.mask || 'configured'})`;
    renderSlotList(info.slots || []);
  } catch {
    summaryEl.textContent = 'Could not read key slot status.';
  }
}

function renderSlotList(slots) {
  const slotsBox = document.querySelector('#vault-slots-list');
  if (!slotsBox) return;
  if (!Array.isArray(slots) || slots.length === 0) {
    slotsBox.hidden = true;
    slotsBox.textContent = '';
    return;
  }
  slotsBox.textContent = slots.map((s) => `Slot ${s.index} (${s.mask}) → ${s.role}`).join('\n');
  slotsBox.style.whiteSpace = 'pre-line';
  slotsBox.hidden = false;
}

document.querySelector('#api-key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const input = document.querySelector('#key');
  const passInput = document.querySelector('#vault-passphrase');
  const saveButton = form.querySelector('button');
  const apiKey = input.value.trim();
  const passphrase = passInput ? passInput.value : '';
  if (!apiKey) return;

  input.disabled = saveButton.disabled = true;
  try {
    const res = await request('/api/config/apikey', post({ apiKey, passphrase }));
    input.value = '';
    if (res.masterKey) {
      const outEl = document.querySelector('#vault-master-output');
      if (outEl) outEl.value = res.masterKey;
    }
    const warnings = Array.isArray(res.warnings) ? res.warnings : [];
    const baseMsg = res.keyCount > 1
      ? `Master Key active (${res.keyCount} keys assigned cleanly).`
      : 'Gemini API key saved.';
    showFeedback(
      warnings.length > 0 ? `${baseMsg} ⚠ ${warnings.join(' | ')}` : baseMsg,
      warnings.length > 0
    );
    await refreshKeySummary();
    if (Array.isArray(res.slotHealth) && res.slotHealth.length > 0) {
      const slotsBox = document.querySelector('#vault-slots-list');
      if (slotsBox) {
        const healthMap = new Map(res.slotHealth.map((h) => [h.slot, h]));
        const lines = (res.slots || []).map((s) => {
          const h = healthMap.get(s.index);
          const tag = !h ? '' : h.status === 'ok' ? ' [OK]' : h.status === 'quota_zero' ? ' [0 QUOTA — use new project]' : ' [WARN]';
          return `Slot ${s.index} (${s.mask}) → ${s.role}${tag}`;
        });
        slotsBox.textContent = lines.join('\n');
        slotsBox.style.whiteSpace = 'pre-line';
        slotsBox.hidden = false;
      }
    }
  } catch (err) {
    showFeedback(err?.message || 'Could not save the Gemini API key.', true);
  } finally {
    input.disabled = saveButton.disabled = false;
  }
});

document.querySelector('#btn-vault-encrypt')?.addEventListener('click', async () => {
  const keysEl = document.querySelector('#vault-keys-input');
  const passEl = document.querySelector('#vault-passphrase');
  const outEl = document.querySelector('#vault-master-output');
  const keys = (keysEl?.value || '').trim();
  if (!keys) {
    showFeedback('Paste 1 or more API keys first.', true);
    return;
  }
  try {
    const res = await request('/api/config/key-bundle/encrypt', post({
      keys,
      passphrase: passEl?.value || ''
    }));
    if (outEl) outEl.value = res.masterKey;
    renderSlotList(res.slots || []);
    showFeedback(`Encrypted ${res.keyCount} key(s) into one Master Key.`);
  } catch (err) {
    showFeedback(err?.message || 'Failed to encrypt keys.', true);
  }
});

document.querySelector('#btn-vault-activate')?.addEventListener('click', async () => {
  const keysEl = document.querySelector('#vault-keys-input');
  const passEl = document.querySelector('#vault-passphrase');
  const outEl = document.querySelector('#vault-master-output');
  const rawKeys = (keysEl?.value || '').trim() || (outEl?.value || '').trim();
  if (!rawKeys) {
    showFeedback('Paste API keys or a Master Key first.', true);
    return;
  }
  try {
    const res = await request('/api/config/apikey', post({
      apiKey: rawKeys,
      passphrase: passEl?.value || ''
    }));
    if (outEl && res.masterKey) outEl.value = res.masterKey;
    const warnings = Array.isArray(res.warnings) ? res.warnings : [];
    const healthMap = new Map((res.slotHealth || []).map((h) => [h.slot, h]));
    const slotsBox = document.querySelector('#vault-slots-list');
    if (slotsBox && Array.isArray(res.slots) && res.slots.length > 0) {
      slotsBox.textContent = res.slots.map((s) => {
        const h = healthMap.get(s.index);
        const tag = !h ? '' : h.status === 'ok' ? ' [OK]' : h.status === 'quota_zero' ? ' [0 QUOTA — use new project]' : ' [WARN]';
        return `Slot ${s.index} (${s.mask}) → ${s.role}${tag}`;
      }).join('\n');
      slotsBox.style.whiteSpace = 'pre-line';
      slotsBox.hidden = false;
    } else {
      renderSlotList(res.slots || []);
    }
    showFeedback(
      warnings.length > 0
        ? `Activated ${res.keyCount} key(s). ⚠ ${warnings.join(' | ')}`
        : `Activated ${res.keyCount} key(s) for MEERA.`,
      warnings.length > 0
    );
    await refreshKeySummary();
  } catch (err) {
    showFeedback(err?.message || 'Failed to activate keys.', true);
  }
});

document.querySelector('#btn-vault-decrypt')?.addEventListener('click', async () => {
  const keysEl = document.querySelector('#vault-keys-input');
  const passEl = document.querySelector('#vault-passphrase');
  const outEl = document.querySelector('#vault-master-output');
  const keyInput = document.querySelector('#key');
  const masterKey = (outEl?.value || '').trim() || (keyInput?.value || '').trim();
  if (!masterKey) {
    showFeedback('Paste a Master Key into the Encrypted Master Key field first.', true);
    return;
  }
  try {
    const res = await request('/api/config/key-bundle/decrypt', post({
      masterKey,
      passphrase: passEl?.value || ''
    }));
    if (keysEl) keysEl.value = (res.keys || []).join('\n');
    renderSlotList(res.slots || []);
    showFeedback(`Decrypted ${res.keyCount} separate key(s) back into the list.`);
  } catch (err) {
    showFeedback(err?.message || 'Failed to decrypt Master Key.', true);
  }
});

document.querySelector('#btn-vault-copy')?.addEventListener('click', async () => {
  const outEl = document.querySelector('#vault-master-output');
  const val = (outEl?.value || '').trim();
  if (!val) {
    showFeedback('No Master Key to copy yet.', true);
    return;
  }
  try {
    await navigator.clipboard.writeText(val);
    showFeedback('Master Key copied to clipboard.');
  } catch {
    outEl.select();
    showFeedback('Select & Ctrl+C to copy the Master Key.');
  }
});

let logRefreshTimer = null;

function stopLogAutoRefresh() {
  if (logRefreshTimer) {
    clearInterval(logRefreshTimer);
    logRefreshTimer = null;
  }
}

async function loadLogs() {
  const selectEl = document.querySelector('#log-file-select');
  const waOnlyEl = document.querySelector('#log-wa-only');
  const viewEl = document.querySelector('#system-log-view');
  if (!viewEl || !selectEl) return;
  const file = selectEl.value || 'live_trace';
  try {
    const res = await request(`/api/logs/${encodeURIComponent(file)}?limit=250`);
    let lines = Array.isArray(res.lines) ? res.lines : [];
    if (waOnlyEl?.checked) {
      const waRe = /WA_|WHATSAPP|mcp_whatsapp|APIKEY|KeyVault|SLOT3/i;
      lines = lines.filter((line) => waRe.test(line));
    }
    const recent = lines.slice(-100);
    viewEl.textContent = recent.length > 0
      ? recent.join('\n')
      : `No matching entries in ${file}.log yet.`;
    viewEl.scrollTop = viewEl.scrollHeight;
  } catch (err) {
    viewEl.textContent = `Could not load ${file}.log (${err?.message || 'offline'}).`;
  }
}

function syncLogAutoRefresh() {
  stopLogAutoRefresh();
  const autoEl = document.querySelector('#log-auto-refresh');
  const systemSection = document.querySelector('#system');
  if (autoEl?.checked && systemSection && !systemSection.hidden) {
    logRefreshTimer = setInterval(() => {
      void loadLogs();
      void loadSlot3State();
    }, 3000);
  }
}

async function loadSlot3State() {
  const proposalsBox = document.querySelector('#slot3-proposals-list');
  const learningsView = document.querySelector('#slot3-learnings-view');
  if (!proposalsBox || !learningsView) return;
  try {
    const state = await request('/api/slot3/state');
    const proposals = Array.isArray(state.proposals) ? state.proposals : [];
    const pending = proposals.filter((p) => p.status === 'pending_approval');

    proposalsBox.textContent = '';
    if (pending.length === 0) {
      proposalsBox.textContent = 'No pending MEERA update proposals.';
    } else {
      for (const prop of pending) {
        const card = document.createElement('div');
        card.className = 'slot3-proposal';
        const titleEl = document.createElement('strong');
        titleEl.textContent = `${prop.title} (${prop.id})`;
        card.appendChild(titleEl);

        const whyEl = document.createElement('small');
        whyEl.textContent = `Why: ${prop.why}`;
        card.appendChild(whyEl);

        const planEl = document.createElement('small');
        planEl.textContent = `Plan: ${prop.plan}`;
        card.appendChild(planEl);

        try {
          const edits = JSON.parse(prop.edits_json || '[]');
          const filesEl = document.createElement('small');
          filesEl.textContent = `Files: ${edits.map((e) => e.path).join(', ')}`;
          card.appendChild(filesEl);
        } catch {}

        const actions = document.createElement('div');
        actions.className = 'vault-actions';

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'action';
        approveBtn.textContent = 'Approve & Apply';
        approveBtn.addEventListener('click', async () => {
          approveBtn.disabled = true;
          try {
            const res = await request(`/api/slot3/proposals/${encodeURIComponent(prop.id)}/approve`, post({}));
            showFeedback(`Applied & committed (${res.commitHash || 'ok'}). Restart MEERA to load updated server.`);
            await loadSlot3State();
          } catch (err) {
            showFeedback(err?.message || 'Apply failed & rolled back.', true);
            await loadSlot3State();
          }
        });

        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'action vault-secondary';
        rejectBtn.textContent = 'Reject';
        rejectBtn.addEventListener('click', async () => {
          rejectBtn.disabled = true;
          try {
            await request(`/api/slot3/proposals/${encodeURIComponent(prop.id)}/reject`, post({}));
            showFeedback(`Proposal ${prop.id} rejected.`);
            await loadSlot3State();
          } catch (err) {
            showFeedback(err?.message || 'Reject failed.', true);
          }
        });

        actions.appendChild(approveBtn);
        actions.appendChild(rejectBtn);
        card.appendChild(actions);
        proposalsBox.appendChild(card);
      }
    }

    const schedulesBox = document.querySelector('#slot3-schedules-list');
    if (schedulesBox) {
      const schedules = Array.isArray(state.schedules) ? state.schedules : [];
      schedulesBox.textContent = '';
      if (schedules.length === 0) {
        schedulesBox.textContent = 'No recurring schedules yet.';
      } else {
        for (const sch of schedules) {
          const row = document.createElement('div');
          row.className = 'slot3-proposal';
          const head = document.createElement('strong');
          head.textContent = `[${sch.enabled ? 'ACTIVE' : 'PAUSED'} · ${sch.target.toUpperCase()}] ${sch.label} (${sch.cron_expr})`;
          row.appendChild(head);

          const meta = document.createElement('small');
          meta.textContent = `Runs: ${sch.run_count}${sch.max_runs ? `/${sch.max_runs}` : ''} | Status: ${sch.last_status || 'scheduled'} | Next: ${sch.next_run_at}`;
          row.appendChild(meta);

          const btns = document.createElement('div');
          btns.className = 'vault-actions';

          const toggleBtn = document.createElement('button');
          toggleBtn.type = 'button';
          toggleBtn.className = 'action vault-secondary';
          toggleBtn.textContent = sch.enabled ? 'Pause' : 'Resume';
          toggleBtn.addEventListener('click', async () => {
            try {
              await request(`/api/slot3/schedules/${encodeURIComponent(sch.id)}/toggle`, post({}));
              await loadSlot3State();
            } catch (err) {
              showFeedback(err?.message || 'Failed to toggle schedule.', true);
            }
          });

          const runBtn = document.createElement('button');
          runBtn.type = 'button';
          runBtn.className = 'action';
          runBtn.textContent = 'Run Now';
          runBtn.addEventListener('click', async () => {
            try {
              await request(`/api/slot3/schedules/${encodeURIComponent(sch.id)}/run`, post({}));
              showFeedback(`Triggered schedule "${sch.label}".`);
              await loadSlot3State();
            } catch (err) {
              showFeedback(err?.message || 'Failed to run schedule.', true);
            }
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'action vault-secondary';
          delBtn.textContent = 'Delete';
          delBtn.addEventListener('click', async () => {
            try {
              await request(`/api/slot3/schedules/${encodeURIComponent(sch.id)}`, { method: 'DELETE' });
              await loadSlot3State();
            } catch (err) {
              showFeedback(err?.message || 'Failed to delete schedule.', true);
            }
          });

          btns.appendChild(toggleBtn);
          btns.appendChild(runBtn);
          btns.appendChild(delBtn);
          row.appendChild(btns);
          schedulesBox.appendChild(row);
        }
      }
    }

    const jobs = Array.isArray(state.jobs) ? state.jobs : [];
    const learnings = Array.isArray(state.learnings) ? state.learnings : [];
    const lines = [];
    for (const j of jobs.slice(0, 6)) {
      lines.push(`[JOB ${j.status}] ${j.jobId}: ${j.goal}`);
    }
    for (const p of proposals.filter((x) => x.status !== 'pending_approval').slice(0, 5)) {
      lines.push(`[UPDATE ${p.status}] ${p.title}${p.commit_hash ? ` (git:${p.commit_hash})` : ''}`);
    }
    for (const l of learnings.slice(0, 6)) {
      lines.push(`[LEARN] ${l.topic}: ${l.solution_pattern}${l.commit_hash ? ` (git:${l.commit_hash})` : ''}`);
    }
    learningsView.textContent = lines.length > 0 ? lines.join('\n') : 'No Ben tasks or learnings recorded yet.';
  } catch (err) {
    learningsView.textContent = `Could not load Ben state (${err?.message || 'offline'}).`;
  }
}

document.querySelector('#btn-slot3-refresh')?.addEventListener('click', () => {
  void loadSlot3State();
});

async function loadProceduresScorecard() {
  const summaryEl = document.querySelector('#procedures-summary');
  const listEl = document.querySelector('#procedures-list');
  if (!summaryEl || !listEl) return;
  try {
    const data = await request('/api/procedures');
    const c = data.counts || {};
    summaryEl.textContent = c.total
      ? `Total: ${c.total} · Verified: ${c.verified || 0} · Draft: ${c.draft || 0} · Weak: ${c.weak || 0} · Stale: ${c.stale || 0}`
      : 'No procedures learned yet.';
    const items = Array.isArray(data.scorecard) ? data.scorecard : [];
    if (items.length === 0) {
      listEl.textContent = 'Run Pilot tasks to start learning reusable procedures automatically.';
      return;
    }
    listEl.innerHTML = '';
    for (const p of items) {
      const row = document.createElement('div');
      row.className = 'slot3-item';
      row.style.display = 'flex';
      row.style.flexDirection = 'column';
      row.style.gap = '6px';

      const top = document.createElement('div');
      top.style.display = 'flex';
      top.style.justifyContent = 'space-between';
      top.style.alignItems = 'center';
      top.style.gap = '8px';

      const title = document.createElement('strong');
      title.textContent = `${p.name} (v${p.version}) · ${p.status.toUpperCase()}`;
      const metrics = document.createElement('small');
      metrics.textContent = p.total_runs > 0
        ? `Success ${p.success_rate_pct}% (${p.success_count}/${p.total_runs}) · Takeover ${p.takeover_rate_pct}%`
        : 'No replay runs yet';
      top.append(title, metrics);

      const meta = document.createElement('small');
      const weakText = p.weakest_step
        ? ` · Weakest step_id=${p.weakest_step.step_id} (${p.weakest_step.fail_count} fail)`
        : '';
      meta.textContent = `${p.scope} · ${p.locale} · ${p.embedding_model}${weakText}`;

      const btns = document.createElement('div');
      btns.className = 'vault-actions';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'action vault-secondary';
      toggleBtn.textContent = p.status === 'disabled' ? 'Enable' : 'Disable';
      toggleBtn.addEventListener('click', async () => {
        toggleBtn.disabled = true;
        try {
          await request(`/api/procedures/${encodeURIComponent(p.id)}/toggle`, post({ enabled: p.status === 'disabled' }));
          await loadProceduresScorecard();
        } catch (err) {
          showFeedback(err?.message || 'Could not toggle procedure.', true);
          toggleBtn.disabled = false;
        }
      });

      const reverifyBtn = document.createElement('button');
      reverifyBtn.type = 'button';
      reverifyBtn.className = 'action';
      reverifyBtn.textContent = 'Re-verify';
      reverifyBtn.hidden = p.status === 'verified';
      reverifyBtn.addEventListener('click', async () => {
        reverifyBtn.disabled = true;
        try {
          await request(`/api/procedures/${encodeURIComponent(p.id)}/reverify`, post({}));
          showFeedback(`Procedure '${p.name}' marked verified.`);
          await loadProceduresScorecard();
        } catch (err) {
          showFeedback(err?.message || 'Could not re-verify procedure.', true);
          reverifyBtn.disabled = false;
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'action vault-secondary';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        try {
          await request(`/api/procedures/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
          showFeedback(`Deleted procedure '${p.name}'.`);
          await loadProceduresScorecard();
        } catch (err) {
          showFeedback(err?.message || 'Could not delete procedure.', true);
          delBtn.disabled = false;
        }
      });

      btns.append(toggleBtn, reverifyBtn, delBtn);
      row.append(top, meta, btns);
      listEl.appendChild(row);
    }
  } catch (err) {
    summaryEl.textContent = 'Could not load procedures.';
    listEl.textContent = `Offline or error (${err?.message || 'unavailable'}).`;
  }
}

document.querySelector('#btn-procedures-refresh')?.addEventListener('click', () => {
  void loadProceduresScorecard();
});

document.querySelector('#log-file-select')?.addEventListener('change', () => {
  void loadLogs();
});
document.querySelector('#log-wa-only')?.addEventListener('change', () => {
  void loadLogs();
});
document.querySelector('#btn-log-refresh')?.addEventListener('click', () => {
  void loadLogs();
});
document.querySelector('#log-auto-refresh')?.addEventListener('change', () => {
  syncLogAutoRefresh();
});

async function refreshExtLlmStatus() {
  const providerEl = document.querySelector('#ext-llm-provider');
  const modelEl = document.querySelector('#ext-llm-model');
  const statusEl = document.querySelector('#ext-llm-status');
  if (!providerEl || !statusEl) return;
  try {
    const info = await request('/api/config/ext-llm');
    providerEl.value = info.provider || 'none';
    if (modelEl && info.model) modelEl.value = info.model;
    statusEl.textContent = info.hasKey && info.provider !== 'none'
      ? `Active: ${info.provider.toUpperCase()} (${info.model})`
      : 'Off — background tasks use your single Gemini key.';
  } catch {
    statusEl.textContent = 'Could not read optional LLM status.';
  }
}

document.querySelector('#ext-llm-provider')?.addEventListener('change', () => {
  const modelEl = document.querySelector('#ext-llm-model');
  if (modelEl) modelEl.value = '';
});

document.querySelector('#btn-ext-llm-save')?.addEventListener('click', async () => {
  const providerEl = document.querySelector('#ext-llm-provider');
  const keyEl = document.querySelector('#ext-llm-key');
  const modelEl = document.querySelector('#ext-llm-model');
  const btn = document.querySelector('#btn-ext-llm-save');
  if (!providerEl || !btn) return;
  btn.disabled = true;
  try {
    const res = await request('/api/config/ext-llm', post({
      provider: providerEl.value,
      apiKey: (keyEl?.value || '').trim(),
      model: (modelEl?.value || '').trim()
    }));
    if (keyEl) keyEl.value = '';
    showFeedback(
      res.provider !== 'none'
        ? `Optional LLM active: ${res.provider.toUpperCase()} (${res.model}).`
        : 'Optional LLM disabled.'
    );
    await refreshExtLlmStatus();
  } catch (err) {
    showFeedback(err?.message || 'Could not validate external LLM key.', true);
  } finally {
    btn.disabled = false;
  }
});

document.querySelector('#btn-ext-llm-clear')?.addEventListener('click', async () => {
  try {
    await request('/api/config/ext-llm', { method: 'DELETE' });
    showFeedback('Optional LLM disabled.');
    await refreshExtLlmStatus();
  } catch (err) {
    showFeedback(err?.message || 'Could not disable optional LLM.', true);
  }
});

async function refreshBenLlmStatus() {
  const providerEl = document.querySelector('#ben-llm-provider');
  const modelEl = document.querySelector('#ben-llm-model');
  const primaryEl = document.querySelector('#ben-llm-primary');
  const statusEl = document.querySelector('#ben-llm-status');
  if (!providerEl || !statusEl) return;
  try {
    const info = await request('/api/config/ben-llm');
    providerEl.value = info.provider || 'none';
    if (modelEl && info.model) modelEl.value = info.model;
    if (primaryEl) primaryEl.checked = info.primary !== false;
    statusEl.textContent = info.hasKey && info.provider === 'nvidia'
      ? `Active for Ben & Pilot Vision: NVIDIA NIM (${info.model}) · ${info.primary ? 'Primary' : 'Fallback'}`
      : 'Off — Ben & Pilot Vision use your single Gemini key (or Groq fallback).';
  } catch {
    statusEl.textContent = 'Could not read Ben NVIDIA status.';
  }
}

document.querySelector('#btn-ben-llm-save')?.addEventListener('click', async () => {
  const providerEl = document.querySelector('#ben-llm-provider');
  const keyEl = document.querySelector('#ben-llm-key');
  const modelEl = document.querySelector('#ben-llm-model');
  const primaryEl = document.querySelector('#ben-llm-primary');
  const btn = document.querySelector('#btn-ben-llm-save');
  if (!providerEl || !btn) return;
  const typedKey = (keyEl?.value || '').trim();
  const provider = providerEl.value === 'none' && typedKey ? 'nvidia' : providerEl.value;
  btn.disabled = true;
  try {
    const res = await request('/api/config/ben-llm', post({
      provider,
      apiKey: typedKey,
      model: (modelEl?.value || '').trim(),
      primary: primaryEl ? Boolean(primaryEl.checked) : true
    }));
    if (keyEl) keyEl.value = '';
    showFeedback(
      res.provider === 'nvidia'
        ? `Ben & Pilot Vision NVIDIA active: ${res.model} (${res.primary ? 'Primary' : 'Fallback'}).`
        : 'Ben NVIDIA disabled (using single Gemini key).'
    );
    await refreshBenLlmStatus();
  } catch (err) {
    showFeedback(err?.message || 'Could not validate Ben NVIDIA key.', true);
  } finally {
    btn.disabled = false;
  }
});

document.querySelector('#btn-ben-llm-clear')?.addEventListener('click', async () => {
  try {
    await request('/api/config/ben-llm', { method: 'DELETE' });
    showFeedback('Ben NVIDIA disabled.');
    await refreshBenLlmStatus();
  } catch (err) {
    showFeedback(err?.message || 'Could not disable Ben NVIDIA.', true);
  }
});

document.querySelector('#close').addEventListener('click', () => {
  stopLogAutoRefresh();
  window.close();
});

async function refreshRagStatus() {
  const ragStatusEl = document.querySelector('#rag-index-status');
  try {
    const rag = await request('/api/rag/status');
    if (ragStatusEl) {
      ragStatusEl.textContent = rag.ok
        ? `FTS4 Index: ${rag.docs_count} docs (${rag.chunks_count} chunks) indexed.`
        : `FTS4 Index error: ${rag.error || 'unavailable'}`;
    }
  } catch {
    if (ragStatusEl) ragStatusEl.textContent = 'Could not check FTS4 index.';
  }
}

document.querySelector('#btn-rag-index')?.addEventListener('click', async () => {
  const btn = document.querySelector('#btn-rag-index');
  const inp = document.querySelector('#rag-folders-input');
  const folders = (inp?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (btn) btn.disabled = true;
  try {
    const res = await request('/api/rag/index', post({ folders: folders.length ? folders : undefined }));
    showFeedback(`Indexed ${res.files_indexed} files (${res.chunks_indexed} chunks); ${res.files_skipped_unchanged} unchanged.`);
    await refreshRagStatus();
  } catch (err) {
    showFeedback(err?.message || 'Folder indexing failed.', true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.querySelector('#btn-rag-clear')?.addEventListener('click', async () => {
  try {
    await request('/api/rag/index', { method: 'DELETE' });
    showFeedback('Local FTS4 index cleared.');
    await refreshRagStatus();
  } catch (err) {
    showFeedback(err?.message || 'Failed clearing FTS4 index.', true);
  }
});

async function refreshVoiceIdStatus() {
  const statusEl = document.querySelector('#voice-id-status');
  const dlBtn = document.querySelector('#btn-voice-id-download');
  const toggleEl = document.querySelector('#voice-id-enabled');
  const forgetOwnerBtn = document.querySelector('#btn-voice-id-forget-owner');
  const listEl = document.querySelector('#voice-id-speakers-list');
  if (!statusEl) return;
  try {
    const info = await request('/api/voice-id/status');
    if (toggleEl) {
      toggleEl.checked = Boolean(info.enabled);
      toggleEl.disabled = !info.modelDownloaded && !info.owner;
    }
    if (dlBtn) {
      if (info.modelDownloaded) {
        dlBtn.textContent = 'Model Downloaded ✓';
        dlBtn.disabled = true;
      } else if (info.modelDownloading) {
        dlBtn.textContent = 'Downloading…';
        dlBtn.disabled = true;
      } else {
        dlBtn.textContent = 'Download ONNX Model (25 MB)';
        dlBtn.disabled = false;
      }
    }
    if (forgetOwnerBtn) {
      forgetOwnerBtn.hidden = !info.owner;
    }
    const parts = [];
    if (info.modelDownloaded) {
      parts.push(info.runtimeLoaded ? 'Model ready & loaded (CPU ONNX)' : 'Model downloaded (loading on demand)');
    } else if (info.modelDownloading) {
      parts.push('Downloading WeSpeaker ONNX model (~25 MB)…');
    } else {
      parts.push('Model not downloaded yet');
    }
    if (info.owner) {
      parts.push(`Owner: ${info.owner.name} (${info.owner.samples} sample${info.owner.samples === 1 ? '' : 's'})`);
    } else {
      parts.push('Owner: not enrolled');
    }
    if (Array.isArray(info.relations) && info.relations.length > 0) {
      parts.push(`Relations: ${info.relations.length}`);
    }
    if (info.lastLoadError) {
      parts.push(`Error: ${info.lastLoadError}`);
    }
    statusEl.textContent = parts.join(' · ');

    if (listEl) {
      const rels = Array.isArray(info.relations) ? info.relations : [];
      if (rels.length === 0) {
        listEl.hidden = true;
        listEl.innerHTML = '';
      } else {
        listEl.hidden = false;
        listEl.innerHTML = '';
        for (const r of rels) {
          const row = document.createElement('div');
          row.className = 'slot3-item';
          row.style.display = 'flex';
          row.style.justifyContent = 'space-between';
          row.style.alignItems = 'center';
          row.style.gap = '8px';
          const span = document.createElement('span');
          span.textContent = `${r.name} (${r.relation}) · ${r.samples} sample${r.samples === 1 ? '' : 's'}`;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'action vault-secondary';
          btn.textContent = 'Forget';
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
              await request('/api/voice-id/forget', post({ role: 'relation', name: r.name }));
              showFeedback(`Forgot Voice ID profile for ${r.name}.`);
              await refreshVoiceIdStatus();
            } catch (err) {
              showFeedback(err?.message || 'Could not forget speaker.', true);
              btn.disabled = false;
            }
          });
          row.append(span, btn);
          listEl.append(row);
        }
      }
    }
  } catch {
    statusEl.textContent = 'Could not read Voice ID status (server offline).';
  }
}

document.querySelector('#btn-voice-id-refresh')?.addEventListener('click', () => {
  void refreshVoiceIdStatus();
});

document.querySelector('#btn-voice-id-download')?.addEventListener('click', async () => {
  const dlBtn = document.querySelector('#btn-voice-id-download');
  const statusEl = document.querySelector('#voice-id-status');
  if (dlBtn) {
    dlBtn.disabled = true;
    dlBtn.textContent = 'Downloading…';
  }
  if (statusEl) statusEl.textContent = 'Downloading WeSpeaker ResNet34 ONNX model (~25 MB)…';
  try {
    const res = await fetch(API + '/api/voice-id/download-model', {
      method: 'POST',
      signal: AbortSignal.timeout(120000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok) {
      throw new Error(body?.error || `Download failed (${res.status})`);
    }
    showFeedback('Voice ID ONNX model downloaded & loaded.');
  } catch (err) {
    showFeedback(err?.message || 'Voice ID model download failed.', true);
  } finally {
    await refreshVoiceIdStatus();
  }
});

document.querySelector('#voice-id-enabled')?.addEventListener('change', async (event) => {
  const el = event.currentTarget;
  el.disabled = true;
  try {
    await request('/api/voice-id/toggle', post({ enabled: Boolean(el.checked) }));
    showFeedback(el.checked ? 'Voice ID lock enabled.' : 'Voice ID lock disabled.');
  } catch (err) {
    showFeedback(err?.message || 'Could not toggle Voice ID.', true);
    el.checked = !el.checked;
  } finally {
    await refreshVoiceIdStatus();
  }
});

document.querySelector('#btn-voice-id-forget-owner')?.addEventListener('click', async () => {
  const btn = document.querySelector('#btn-voice-id-forget-owner');
  if (btn) btn.disabled = true;
  try {
    await request('/api/voice-id/forget', post({ role: 'owner' }));
    showFeedback('Owner Voice ID cleared.');
  } catch (err) {
    showFeedback(err?.message || 'Could not clear owner Voice ID.', true);
  } finally {
    if (btn) btn.disabled = false;
    await refreshVoiceIdStatus();
  }
});

void loadSettings();
void refreshKeySummary();
void refreshBenLlmStatus();
void refreshExtLlmStatus();
void refreshRagStatus();
void refreshVoiceIdStatus();
