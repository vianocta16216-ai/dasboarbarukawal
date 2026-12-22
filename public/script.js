// A new navigation requires credentials; only reload in the same tab retains login.
const TAB_SESSION_KEY='kawal_spip_tab_session_v1';
try{if(performance.getEntriesByType('navigation')[0]?.type!=='reload')sessionStorage.removeItem(TAB_SESSION_KEY);}catch{}
window.addEventListener('pageshow',event=>{if(event.persisted){sessionStorage.removeItem(TAB_SESSION_KEY);location.reload();}});
function kawalTabSession(){try{return sessionStorage.getItem(TAB_SESSION_KEY)||'';}catch{return '';}}
// ====== STATUS GLOBAL ======
let rows = [];
let currentYear = new Date().getFullYear().toString();
let currentUser = null;
let appInitializedAfterAuth = false;
let appInitializationPromise=null;
let authEpoch=0;
let offlineAutosaveInitialized=false;
let dashboardMode = 'internal';
let bpkpOfficialScore = null;
let bpkpScoreLoadedAt = 0;
let bpkpScoreLoadedYear = '';
let SUBUNSUR_DATA = {};
let PARAM_LIST = [];
let saveTimer = null;


// ====== REALTIME MULTI-USER ======
let realtimeSocket = null;
let realtimeReconnectTimer = null;
let realtimeReconnectAttempt = 0;
let realtimeRefreshTimer = null;
let realtimeRefreshPending = false;
let realtimeHeartbeatTimer = null;
let realtimeConnectingYear = null;

function isEditingFormField() {
  const el = document.activeElement;
  return !!(el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

function ensureRealtimeBadge() {
  let badge = document.getElementById('realtimeStatusBadge');
  if (badge) return badge;
  badge = document.createElement('div');
  badge.id = 'realtimeStatusBadge';
  badge.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:9999;padding:7px 11px;border-radius:999px;background:rgba(255,255,255,.96);box-shadow:0 4px 16px rgba(15,23,42,.14);font:600 12px/1.2 system-ui,-apple-system,Segoe UI,sans-serif;color:#475569;border:1px solid #e2e8f0;pointer-events:none;transition:opacity .2s ease;';
  document.body.appendChild(badge);
  return badge;
}

function setRealtimeBadge(text, state='idle') {
  const badge = ensureRealtimeBadge();
  setUiLabel(badge,state==='online'?'cloud':state==='error'?'alert':'refresh',text);
  badge.dataset.state = state;
  badge.style.color = state === 'online' ? '#166534' : state === 'error' ? '#b91c1c' : '#475569';
  badge.style.borderColor = state === 'online' ? '#bbf7d0' : state === 'error' ? '#fecaca' : '#e2e8f0';
}

// Refresh only affected OPDs. One leading timer per burst avoids starvation,
// while a second set collects changes arriving during the current request.
const realtimeRows = new Set();
let realtimeFull = false;
let realtimeBusy = false;
let realtimeFailures = 0;
let dashboardRevision = 0;
let pemdaRefreshTimer = null;
const fieldWrites = new Map();

function dashboardBusy() {
  return document.hidden || !navigator.onLine || !appInitializedAfterAuth ||
    isSaving || pendingSave || kkPmDirty || fieldWrites.size || isEditModalOpen() ||
    (isEditingFormField() && document.activeElement.id !== 'opdSearch' &&
     document.activeElement.id !== 'yearSelect');
}

function scheduleRealtimeRefresh(reason, opdId) {
  if (!currentUser) return;
  const id = String(opdId || '');
  if (id && rows.some(row => String(row.id) === id)) realtimeRows.add(id);
  else realtimeFull = true;
  realtimeRefreshPending = true;
  resumeDashboardRefresh();
}

function resumeDashboardRefresh() {
  if (!realtimeRefreshPending || realtimeBusy || realtimeRefreshTimer || !currentUser ||
      document.hidden || !navigator.onLine) return;
  const delay = realtimeFailures ? Math.min(30000, 1500 * 2 ** realtimeFailures) : 900;
  realtimeRefreshTimer = setTimeout(flushDashboardRefresh, delay + Math.random() * 750);
}

async function flushDashboardRefresh() {
  realtimeRefreshTimer = null;
  if (!currentUser || !realtimeRefreshPending) return;
  if (dashboardBusy() || dashboardLoads.size) {
    // Form/modal close may not fire focusout. Keep exactly one deferred retry.
    if (!document.hidden && navigator.onLine)
      realtimeRefreshTimer = setTimeout(flushDashboardRefresh, 2200);
    return;
  }
  const year = String(currentYear), epoch = authEpoch, revision = dashboardRevision;
  const ids = [...realtimeRows];
  const full = realtimeFull || !ids.length || ids.length > 24;
  realtimeFull = realtimeRefreshPending = false;
  realtimeRows.clear();
  realtimeBusy = true;
  const sameView = () => year === String(currentYear) && epoch === authEpoch && currentUser;
  try {
    if (full) {
      await loadData({throwOnError:true, background:true});
    } else {
      const changes = await callServer('getData', {
        year, format:'dashboard-v2', changedOpds:JSON.stringify(ids)
      });
      if (!sameView()) return;
      if (dashboardBusy() || revision !== dashboardRevision || dashboardLoads.size) {
        ids.forEach(id => realtimeRows.add(id));
        realtimeRefreshPending = true;
        return;
      }
      const byId = new Map(rows.map(row => [String(row.id), row]));
      const requested = new Set(ids);
      // An older server may ignore the filter. A removed OPD or changed scope
      // requires a new authorized snapshot, never a splice from another scope.
      if (!Array.isArray(changes) || changes.length !== ids.length ||
          changes.some(row => !byId.has(String(row.id)) || !requested.delete(String(row.id)))) {
        await loadData({throwOnError:true, background:true});
      } else {
        for (const raw of changes) Object.assign(byId.get(String(raw.id)), normalizeDashboardRow(raw));
        rows.sort(compareDashboardRows);
        applyOfflineQueueToRows();
        render(new Set(ids));
        if(ids.includes(String(reportUploadEditingRowId)) &&
           document.getElementById('reportUploadModal')?.classList.contains('active')){
          renderReportUploadList(byId.get(String(reportUploadEditingRowId)),reportUploadEditingType);
        }
        if(ids.includes(String(rtpEvidenceEditingRowId)) &&
           document.getElementById('rtpEvidenceModal')?.classList.contains('active')){
          renderRtpEvidenceList(byId.get(String(rtpEvidenceEditingRowId)));
        }
      }
    }
    if (sameView()) {
      realtimeFailures = 0;
      setRealtimeBadge('Data tersinkron', 'online');
    }
  } catch {
    if (sameView()) {
      realtimeFull = realtimeRefreshPending = true;
      realtimeFailures = Math.min(5, realtimeFailures + 1);
      setRealtimeBadge('Menunggu sinkronisasi', 'error');
    }
  } finally {
    realtimeBusy = false;
    resumeDashboardRefresh();
  }
}

function schedulePemdaRefresh() {
  if (pemdaRefreshTimer) return;
  const epoch = authEpoch, year = currentYear;
  pemdaRefreshTimer = setTimeout(() => {
    pemdaRefreshTimer = null;
    if (epoch !== authEpoch || currentYear !== year || !currentUser) return;
    const showWorkflow = document.getElementById('pemdaWorkflowModal')?.classList.contains('active');
    const showPm = document.getElementById('pemdaPmDashboardModal')?.classList.contains('active');
    if (!showWorkflow && !showPm) return;
    if (document.hidden || isEditingFormField() || pemdaWorkflowUi.loading || pemdaPmDash.loading) {
      schedulePemdaRefresh();
      return;
    }
    if (showWorkflow) loadPemdaWorkflow(false).catch(()=>{});
    if (showPm) loadPemdaPmDashboard(false).catch(()=>{});
  }, 1200 + Math.random()*650);
}

function closeRealtimeSocket() {
  clearTimeout(realtimeRefreshTimer);
  clearTimeout(pemdaRefreshTimer);
  clearTimeout(workbookBackgroundSyncTimer);
  workbookBackgroundSyncTimer = realtimeRefreshTimer = pemdaRefreshTimer = null;
  realtimeFull = realtimeRefreshPending = false;
  realtimeFailures = 0;
  realtimeRows.clear();
  clearTimeout(realtimeReconnectTimer);
  clearInterval(realtimeHeartbeatTimer);
  realtimeReconnectTimer = null;
  realtimeHeartbeatTimer = null;
  if (realtimeSocket) {
    try { realtimeSocket.close(1000, 'change-year'); } catch {}
  }
  realtimeSocket = null;
  realtimeConnectingYear = null;
}

function connectRealtime() {
  if (!currentUser) { closeRealtimeSocket(); setRealtimeBadge('Realtime menunggu login', 'idle'); return; }
  // Pages Function authenticates the socket and the Durable Object filters each
  // event by OPD scope. Scoped users can therefore receive safe realtime updates.
  const year = String(currentYear || document.getElementById('yearSelect')?.value || new Date().getFullYear());
  if (!year || typeof WebSocket === 'undefined') return;
  if (realtimeSocket && realtimeConnectingYear === year && [WebSocket.OPEN, WebSocket.CONNECTING].includes(realtimeSocket.readyState)) return;

  closeRealtimeSocket();
  realtimeConnectingYear = year;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${location.host}/realtime?year=${encodeURIComponent(year)}`;
  setRealtimeBadge('Menghubungkan realtime…', 'idle');

  let ws;
  try { ws = new WebSocket(wsUrl); } catch (err) {
    setRealtimeBadge('Realtime menunggu koneksi', 'error');
    scheduleRealtimeReconnect();
    return;
  }
  realtimeSocket = ws;

  ws.addEventListener('open', () => {
    if (realtimeSocket !== ws) return;
    if (realtimeReconnectAttempt > 0 && appInitializedAfterAuth) scheduleRealtimeRefresh('Koneksi pulih');
    realtimeReconnectAttempt = 0;
    setRealtimeBadge('Realtime aktif', 'online');
    clearInterval(realtimeHeartbeatTimer);
    realtimeHeartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch {}
      }
    }, 25000);
  });

  ws.addEventListener('message', (event) => {
    if (realtimeSocket !== ws) return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'connected' || msg.type === 'pong') return;
      if (msg.type === 'data-changed' && String(msg.year) === String(currentYear)) {
        // A Drive worker finishes asynchronously after the upload request has
        // already returned R2-pending. Refresh the matching evidence panel so
        // the operator can see the verified Google Drive status without reload.
        if (msg.action === 'driveBackupCompleted' || msg.action === 'driveBackupQueued') {
          // Queue events are informational only: never reload the whole dashboard
          // while an upload is in progress. Refresh only the panel that owns the file.
          if (msg.action === 'driveBackupQueued') {
            setRealtimeBadge('R2 tersimpan · Google Drive sedang diproses otomatis', 'idle');
            return;
          }
          if (msg.driveBackupType==='workbook_evidence' && workbookEvidenceRow &&
              String(workbookEvidenceRow.id)===String(msg.opdId) && isEditModalOpen()) {
            wbScheduleDriveAutoRefresh(workbookEvidenceRow,0,1200);
          } else if (msg.driveBackupType==='pemda_workbook_evidence') {
            schedulePemdaRefresh();
          } else if (msg.driveBackupType==='lhe_evidence' && String(lheUi?.opdId)===String(msg.opdId) &&
                     document.getElementById('lheFollowupModal')?.classList.contains('active') && !isEditingFormField()) {
            loadLheFollowups().catch(()=>{});
          }
          if (msg.opdId) scheduleRealtimeRefresh('Evidence tersinkron',msg.opdId);
          setRealtimeBadge('Evidence tersimpan dan terverifikasi di R2 + Google Drive', 'online');
          return;
        }
        // The server filters every event by the session's OPD scope before it reaches
        // this handler; reload the selected year for durable consistency.
        // QA APIP is stored in a sparse table. Update only its OPD summary so a QA
        // edit from another user does not force all viewers to reload the full dataset.
        if ((msg.action === 'saveQaApipChecklistItem' || msg.action === 'deleteQaApipChecklistItem' || msg.action === 'saveQaApipItem' || msg.action === 'deleteQaApipItem' || msg.action === 'saveQaApipFileReview') && msg.opdId) {
          const row = rows.find(r => String(r.id) === String(msg.opdId));
          // Checklist administratif 10 butir bukan 520 file evidence. Jangan
          // pernah menimpa Hasil QA per file dengan ringkasan checklist tersebut.
          if (row && msg.summary && ['saveQaApipItem','deleteQaApipItem','saveQaApipFileReview'].includes(msg.action)) {
            row.qaApipSummary = msg.summary;
            row.qaApip = msg.summary.status || row.qaApip || 'Belum';
            updateQaApipTableSummary(row, msg.summary);
            updateKpisLocal();
          }
          if (msg.action === 'saveQaApipItem' || msg.action === 'deleteQaApipItem') qaApipSyncActiveItem(msg);
          if(msg.action==='saveQaApipFileReview'&&qaApipCurrentRow&&String(qaApipCurrentRow.id)===String(msg.opdId)){
            const id='QA-FILE-'+String(msg.uploadId||'');
            if(!qaApipSaveTimers.has(id)&&msg.item){
              qaApipSetState(id,qaApipNormalizeState(msg.item));
              const rowEl=document.querySelector(`#qaApipContent [data-qa-item="${CSS.escape(id)}"]`);
              if(rowEl){['availability','identityDoc','validity','periodOk','substance','note'].forEach(field=>{
                const control=rowEl.querySelector(`[data-qa-field="${field}"]`);
                if(control)control.value=qaApipGetState(id)[field]||'';
              });qaApipUpdateItemRow(rowEl);}else qaApipUpdateModalSummary(qaApipCurrentRow);
              if(qaApipTab!=='form'&&!isEditingFormField())renderQaApipModal();
            }
          }
          // The Durable Object sends identifiers, not review contents.
          if (!msg.summary && !msg.action.includes('Checklist')) {
            scheduleRealtimeRefresh('QA APIP',msg.opdId);
            if (String(qaApipCurrentRow?.id)===String(msg.opdId) &&
                document.getElementById('qaApipModal')?.classList.contains('active'))
              scheduleQaApipEvidenceRefresh();
          }
          setRealtimeBadge('QA APIP tersinkron', 'online');
          return;
        }
        if ((msg.action === 'saveKkPmItem' || msg.action === 'deleteKkPmItem') && msg.opdId && msg.summary) {
          const row = rows.find(r => String(r.id) === String(msg.opdId));
          if (row) { row.kkPmSummary = msg.summary; updateKkPmTableSummary(row, msg.summary); updateKpisLocal(); }
          setRealtimeBadge('KK PM SPIP tersinkron', 'online');
          return;
        }
        if (['savePemdaSampling','savePemdaVerification','createPemdaKkPmWorkbook','updateKkPmTemplateConfig','uploadPemdaWorkbookEvidence','deletePemdaWorkbookEvidence','savePemdaWorkbookEvidenceVerification','retryDriveBackup'].includes(msg.action)) {
          schedulePemdaRefresh();
          setRealtimeBadge('Alur verifikasi Pemda tersinkron', 'online');
          return;
        }
        if (msg.action === 'uploadWorkbookEvidence' || msg.action === 'deleteWorkbookEvidence' || msg.action === 'saveWorkbookEvidenceVerification' || msg.action === 'replaceWorkbookEvidenceFile' || msg.action === 'retryDriveBackup') {
          scheduleRealtimeRefresh('Evidence workbook diperbarui operator lain',msg.opdId);
          if (msg.opdId && typeof qaApipCurrentRow !== 'undefined' && qaApipCurrentRow && String(qaApipCurrentRow.id) === String(msg.opdId) && document.getElementById('qaApipModal')?.classList.contains('active')) {
            scheduleQaApipEvidenceRefresh();
          }
          return;
        }
        if (msg.action==='bpkpOfficialScoreUpdated') { loadBpkpOfficialScore(true); return; }
        const structural=['addOpd','deleteOpd','addYear','deleteYear','restoreBackup','saveData'].includes(msg.action);
        scheduleRealtimeRefresh(msg.action, structural ? null : msg.opdId);
      }
    } catch {}
  });

  ws.addEventListener('error', () => {
    if (realtimeSocket !== ws) return;
    setRealtimeBadge('Realtime terputus sementara', 'error');
  });

  ws.addEventListener('close', () => {
    if (realtimeSocket !== ws) return;
    clearInterval(realtimeHeartbeatTimer);
    realtimeHeartbeatTimer = null;
    if (realtimeSocket === ws) realtimeSocket = null;
    scheduleRealtimeReconnect();
  });
}

function scheduleRealtimeReconnect() {
  clearTimeout(realtimeReconnectTimer);
  if (!currentUser || !navigator.onLine) return;
  const delay = Math.min(15000, 1000 * (2 ** Math.min(realtimeReconnectAttempt++, 4))) + Math.floor(Math.random() * 400);
  realtimeReconnectTimer = setTimeout(() => connectRealtime(), delay);
}

window.addEventListener('online', () => {
  flushOfflineSaves();
  retryIndexedDbUploads();
  connectRealtime();
  if (currentUser) scheduleRealtimeRefresh('Daring kembali');
});
window.addEventListener('offline', () => setRealtimeBadge('Offline — realtime menunggu', 'error'));
document.addEventListener('focusout', () => {
  resumeDashboardRefresh();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    connectRealtime();
    resumeDashboardRefresh();
    if(currentUser && appInitializedAfterAuth) scheduleBackgroundWorkbookSync();
  }
});


// ====== AUTOSAVE OFFLINE / KONEKSI LAMBAT ======
// Perubahan disimpan ke browser terlebih dahulu saat server tidak dapat dihubungi.
// Antrian ini kemudian dikirim ulang otomatis ketika koneksi kembali normal.
const OFFLINE_QUEUE_KEY = 'kawal-spip-offline-save-v1';
const MODAL_DRAFT_KEY = 'kawal-spip-modal-draft-v2';
let modalDraftTimer = null;
// New local drafts and pending saves are isolated by account, even on a shared PC.
function accountStorageKey(base) {
  return base + ':' + encodeURIComponent(currentUser?.username || '');
}
function readAccountStorage(base) {
  if (!currentUser?.username) return null;
  const key=accountStorageKey(base);
  const value=localStorage.getItem(key);
  if (value!==null) return value;
  // Pre-update data had no owner. Never silently bind it to a different operator.
  const old=localStorage.getItem(base);
  if (!old) return null;
  const label=base===MODAL_DRAFT_KEY?'draf isian':'perubahan yang belum terkirim';
  if (!window.confirm('Ada '+label+' dari versi lama pada perangkat ini. Pulihkan hanya jika data tersebut milik akun '+currentUser.username+'. Pilih Batal untuk membiarkannya tersimpan.')) return null;
  localStorage.setItem(key,old);
  localStorage.removeItem(base);
  return old;
}

function isEditModalOpen() {
  const el = document.getElementById('editModal');
  return !!(el && el.classList.contains('active'));
}

function readModalDraft() {
  try {
    const raw = readAccountStorage(MODAL_DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    return d && d.year && d.opdId ? d : null;
  } catch { return null; }
}

function getModalFieldValueFromSnapshot(subCode,paramId,field) {
  const v = editingSubunsurSnapshot?.[subCode]?.[paramId]?.[field];
  return field === 'level' ? String(Number(v ?? 0) || 0) : String(v ?? '');
}

function writeModalDraftNow() {
  if (!editingRowId || !isEditModalOpen()) return;
  try {
    const draft = { year:String(currentYear), opdId:String(editingRowId), savedAt:Date.now(), fields:[] };
    document.querySelectorAll('#subunsurContainer select[data-sub], #subunsurContainer textarea[data-sub]').forEach(el => {
      const subCode=el.dataset.sub, paramId=el.dataset.param, field=el.dataset.field || 'level';
      const value=String(el.value ?? '');
      const baseValue=getModalFieldValueFromSnapshot(subCode,paramId,field);
      if(value !== baseValue){
        draft.fields.push({ subCode, paramId, field, value, baseValue });
      }
    });
    if (draft.fields.length) {
      localStorage.setItem(accountStorageKey(MODAL_DRAFT_KEY), JSON.stringify(draft));
    } else {
      localStorage.removeItem(accountStorageKey(MODAL_DRAFT_KEY));
    }
  } catch(e) {
    console.warn('Draft autosave modal gagal:', e);
  }
}

function scheduleModalDraftSave() {
  clearTimeout(modalDraftTimer);
  modalDraftTimer = setTimeout(writeModalDraftNow, 250);
}

function restoreModalDraft() {
  const d = readModalDraft();
  if (!d || String(d.year)!==String(currentYear) || String(d.opdId)!==String(editingRowId)) return;
  let restored = 0, skipped = 0;
  for (const f of (Array.isArray(d.fields) ? d.fields : [])) {
    const sel = `#subunsurContainer [data-sub="${CSS.escape(String(f.subCode||''))}"][data-param="${CSS.escape(String(f.paramId||''))}"][data-field="${CSS.escape(String(f.field||''))}"]`;
    const el = document.querySelector(sel);
    if (!el) continue;
    const currentServerValue=getModalFieldValueFromSnapshot(String(f.subCode||''),String(f.paramId||''),String(f.field||'level'));
    const baseValue=String(f.baseValue ?? '');
    // A stale draft is never allowed to overwrite a newer server value.
    if(baseValue && currentServerValue !== baseValue){ skipped++; continue; }
    el.value = f.value ?? '';
    restored++;
  }
  if (skipped) {
    clearModalDraft();
  }
  if (restored) {
    const st=document.getElementById('modalSaveStatus');
    if(st){ st.style.display='block'; st.style.color='#b45309'; setUiLabel(st,'stack','Draft lokal dipulihkan. Perubahan yang lebih baru dari server tetap dipertahankan.'); }
  }
}

function clearModalDraft() {
  clearTimeout(modalDraftTimer);
  modalDraftTimer = null;
  try { localStorage.removeItem(accountStorageKey(MODAL_DRAFT_KEY)); } catch {}
}

let offlineSaveQueue = [];
let offlineFlushTimer = null;
let offlineFlushRunning = false;

function isNetworkError(err) {
  return !err || err.name === 'TypeError' || /failed to fetch|network|offline|load failed|fetch/i.test(String(err.message || err));
}

function setConnectionStatus(message, type='') {
  const el = document.getElementById('saveStatus');
  if (!el) return;
  setUiLabel(el,type==='success'?'check':type==='error'?'alert':'refresh',message);
  el.dataset.statusType = type;
}

function loadOfflineQueue() {
  try {
    const raw = readAccountStorage(OFFLINE_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    offlineSaveQueue = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn('Tidak dapat membaca autosave lokal:', e);
    offlineSaveQueue = [];
  }
}

function persistOfflineQueue() {
  try {
    if (offlineSaveQueue.length) {
      localStorage.setItem(accountStorageKey(OFFLINE_QUEUE_KEY), JSON.stringify(offlineSaveQueue));
    } else {
      localStorage.removeItem(accountStorageKey(OFFLINE_QUEUE_KEY));
    }
  } catch (e) {
    console.warn('Autosave lokal gagal disimpan:', e);
    setConnectionStatus('Penyimpanan lokal browser penuh', 'error');
  }
}

function queueOfflineSave(action, params, reason='Koneksi terputus') {
  const allowed = new Set(['saveData','saveRow','saveSubunsur','saveField']);
  if (!allowed.has(action)) return;

  // Simpan perubahan subunsur satu field per item. Ini mencegah dua perubahan
  // pada parameter yang berbeda saling menggantikan ketika offline.
  if (action === 'saveSubunsur' && Array.isArray(params?.changes) && params.changes.length > 1) {
    for (const change of params.changes) {
      queueOfflineSave('saveSubunsur', { opdId:params.opdId, year:params.year || currentYear, changes:[change] }, reason);
    }
    return;
  }

  const item = { action, params, year: params?.year || currentYear, queuedAt: Date.now(), reason };
  let key = `${action}:${item.year}`;
  if (action === 'saveRow') key += `:${params?.row?.id || ''}`;
  if (action === 'saveSubunsur') {
    const c = params?.changes?.[0] || {};
    key += `:${params?.opdId || ''}:${c.subCode || ''}:${c.paramId || ''}:${c.field || ''}`;
  }
  if (action === 'saveField') key += `:${params?.opdId || ''}:${params?.field || ''}`;
  if (action === 'saveData') key += ':all';

  item.key = key;
  offlineSaveQueue = offlineSaveQueue.filter(x => x.key !== key);
  offlineSaveQueue.push(item);
  persistOfflineQueue();
  setConnectionStatus(`Offline — perubahan disimpan di perangkat (${offlineSaveQueue.length})`, 'offline');
  if (navigator.onLine) scheduleOfflineFlush(1200);
}

function applyOfflineQueueToRows() {
  if (!Array.isArray(rows) || !offlineSaveQueue.length) return;

  // Urutan mengikuti waktu antrian.
  [...offlineSaveQueue].sort((a,b) => a.queuedAt - b.queuedAt).forEach(item => {
    const p = item.params || {};
    if (item.action === 'saveData') {
      // Never replace the entire current `rows` array from an offline snapshot.
      // Merge only scalar/top-level values by OPD id so nested evidence cannot jump
      // between OPDs/columns when an old browser reconnects.
      try {
        const savedRows = typeof p.rows === 'string' ? JSON.parse(p.rows) : p.rows;
        if (Array.isArray(savedRows) && String(item.year) === String(currentYear)) {
          savedRows.forEach(sr => {
            if (!sr?.id) return;
            const row = rows.find(r => r.id === sr.id);
            if (!row) return;
            for (const field of ['opd','evidence','qaApip','rtp','status']) {
              if (Object.prototype.hasOwnProperty.call(sr, field)) row[field] = sr[field];
            }
          });
        }
      } catch {}
      return;
    }

    if (String(item.year) !== String(currentYear)) return;

    if (item.action === 'saveRow' && p.row?.id) {
      const idx = rows.findIndex(r => r.id === p.row.id);
      if (idx >= 0) rows[idx] = p.row;
      else rows.push(p.row);
    }

    if (item.action === 'saveSubunsur' && p.opdId) {
      const row = rows.find(r => r.id === p.opdId);
      if (row && Array.isArray(p.changes)) {
        p.changes.forEach(c => {
          if (!c?.subCode || !c?.paramId || !c?.field) return;
          row.subunsurs = row.subunsurs || {};
          row.subunsurs[c.subCode] = row.subunsurs[c.subCode] || {};
          row.subunsurs[c.subCode][c.paramId] = row.subunsurs[c.subCode][c.paramId] || {level:0};
          row.subunsurs[c.subCode][c.paramId][c.field] = c.value;
          if (c.field === 'level') {
            row.parameterLevels = row.parameterLevels || {};
            row.parameterLevels[`${c.subCode}|${c.paramId}`] = Math.max(0,Math.min(5,Number(c.value)||0));
          }
        });
        if(p.structureProcessBreakdown?.source==='verified_evidence_only')row.structureProcessBreakdown=p.structureProcessBreakdown;
        if(p.nilaiStrukturProses!=null){row.nilaiStrukturProses=Number(p.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;}
        else {row.nilaiStrukturProses=calculateSA(row);row.sa=row.nilaiStrukturProses;}
      } else if (row && p.subunsurs) {
        row.subunsurs = p.subunsurs;
        if(p.structureProcessBreakdown?.source==='verified_evidence_only')row.structureProcessBreakdown=p.structureProcessBreakdown;
        if(p.nilaiStrukturProses!=null){row.nilaiStrukturProses=Number(p.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;}
        else {row.nilaiStrukturProses=calculateSA(row);row.sa=row.nilaiStrukturProses;}
      }
    }

    if (item.action === 'saveField' && p.opdId && p.field) {
      const row = rows.find(r => r.id === p.opdId);
      if (row) row[p.field] = p.value;
    }
  });
}

function scheduleOfflineFlush(delay=300) {
  clearTimeout(offlineFlushTimer);
  offlineFlushTimer = setTimeout(flushOfflineSaves, delay);
}

async function flushOfflineSaves() {
  if (!currentUser || !appInitializedAfterAuth || offlineFlushRunning || !offlineSaveQueue.length || !navigator.onLine) return;
  const epoch=authEpoch;
  offlineFlushRunning = true;
  setConnectionStatus(`Mengirim ${offlineSaveQueue.length} perubahan tersimpan...`, 'syncing');

  try {
    while (offlineSaveQueue.length && navigator.onLine) {
      const item = offlineSaveQueue[0];
      try {
        await callServerWithRetry(item.action, item.params, 2);
        if (epoch!==authEpoch) return;
        // A new edit can replace the in-flight item while the request is pending.
        if (offlineSaveQueue[0]===item) offlineSaveQueue.shift();
        persistOfflineQueue();
      } catch (err) {
        if (epoch!==authEpoch) return;
        // Jangan menghapus data lokal jika koneksi masih bermasalah.
        if (isNetworkError(err) || err.transient || !navigator.onLine) {
          setConnectionStatus(`Menunggu koneksi — ${offlineSaveQueue.length} perubahan aman di perangkat`, 'offline');
        } else {
          // Error server non-network tetap ditahan untuk mencegah kehilangan perubahan.
          setConnectionStatus(`${offlineSaveQueue.length} perubahan belum tersimpan ke server`, 'error');
        }
        break;
      }
    }

    if (!offlineSaveQueue.length) {
      setConnectionStatus('Semua perubahan tersimpan', 'success');
      setTimeout(() => {
        const el = document.getElementById('saveStatus');
        if (el && el.dataset.statusType === 'success') el.textContent = '';
      }, 2500);
      render();
      updateKpisLocal();
    }
  } finally {
    offlineFlushRunning = false;
  }
}

function queueCurrentRowsForAutosave(reason='Koneksi terputus') {
  if (!Array.isArray(rows)) return;
  const fields = rows.map(({id,opd,evidence,qaApip,rtp,status})=>({id,opd,evidence,qaApip,rtp,status}));
  queueOfflineSave('saveData', { rows: JSON.stringify(fields), year: currentYear }, reason);
}

function initOfflineAutosave() {
  loadOfflineQueue();
  if(offlineAutosaveInitialized)return;
  offlineAutosaveInitialized=true;

  window.addEventListener('offline', () => {
    setConnectionStatus('Koneksi terputus — perubahan berikutnya akan disimpan otomatis di perangkat', 'offline');
  });

  window.addEventListener('online', () => {
    setConnectionStatus('Koneksi kembali — menyinkronkan perubahan...', 'syncing');
    scheduleOfflineFlush(150);
  });

  // Coba sinkronisasi saat tab kembali aktif.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleOfflineFlush(100);
  });

  if (offlineSaveQueue.length) {
    applyOfflineQueueToRows();
    setConnectionStatus(`${offlineSaveQueue.length} perubahan menunggu sinkronisasi`, 'offline');
    scheduleOfflineFlush(500);
  }

  // Pengaman tambahan: jika server sempat 5xx/429 atau koneksi sangat lambat,
  // antrian akan dicoba lagi berkala tanpa pengguna perlu menekan tombol apa pun.
  setInterval(() => {
    if (navigator.onLine && offlineSaveQueue.length) flushOfflineSaves();
  }, 30000);

  // Only re-send local files whose upload did not receive an R2 acknowledgement.
  // Google Drive retries are exclusively handled by the server-side durable queue.
  setInterval(() => { retryIndexedDbUploads(); }, 15000);
  window.addEventListener('online', () => setTimeout(retryIndexedDbUploads, 3000));
}

let isAddingOpd = false;
let isAddingYear = false;
let isDeletingYear = false;
let isCreatingBackup = false;
let isRestoringBackup = false;
let isDeletingFile = false;
let isSaving = false;
let pendingSave = false;
let kkPmDirty = false;
let chartInstance = null;
// Emit a minimal DOM change only when the pending count changes.
let updateUploadActivity = () => {};
const pendingUploadFiles = new class extends Map {
  set(key,file) {
    const before=this.size;
    super.set(key,file);
    if (before!==this.size) updateUploadActivity();
    return this;
  }
  delete(key) {
    const removed=super.delete(key);
    if (removed) updateUploadActivity();
    return removed;
  }
  clear() { super.clear(); updateUploadActivity(); }
}();

// ====== OFFLINE FILE QUEUE (IndexedDB) ======
const OFFLINE_FILE_DB = 'kawal-spip-offline-files-v1';
const OFFLINE_FILE_STORE = 'uploads';
let offlineFileDbPromise = null;
function openOfflineFileDb(){
  if(offlineFileDbPromise) return offlineFileDbPromise;
  offlineFileDbPromise=new Promise((resolve,reject)=>{
    if(!('indexedDB' in window)){ reject(new Error('IndexedDB tidak tersedia')); return; }
    const req=indexedDB.open(OFFLINE_FILE_DB,1);
    req.onupgradeneeded=()=>{ const db=req.result; if(!db.objectStoreNames.contains(OFFLINE_FILE_STORE)) db.createObjectStore(OFFLINE_FILE_STORE,{keyPath:'uploadId'}); };
    req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error||new Error('IndexedDB gagal dibuka'));
  });
  return offlineFileDbPromise;
}
async function savePendingUploadToIndexedDB(record){
  if(!record.owner && currentUser?.username)record.owner=currentUser.username;
  try{ const db=await openOfflineFileDb(); await new Promise((resolve,reject)=>{const tx=db.transaction(OFFLINE_FILE_STORE,'readwrite');tx.objectStore(OFFLINE_FILE_STORE).put(record);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);}); return true; }catch(e){ console.warn('Gagal menyimpan file offline:',e); return false; }
}
async function persistUploadBeforeSend(record){
  const saved=await savePendingUploadToIndexedDB(record);
  if(!saved) throw new Error('File belum dapat diamankan di penyimpanan lokal browser (IndexedDB). Upload dibatalkan agar file tidak hilang saat koneksi terputus. Periksa ruang penyimpanan browser, lalu pilih file kembali.');
  return true;
}
async function deletePendingUploadFromIndexedDB(uploadId){
  try{ const db=await openOfflineFileDb(); await new Promise((resolve,reject)=>{const tx=db.transaction(OFFLINE_FILE_STORE,'readwrite');tx.objectStore(OFFLINE_FILE_STORE).delete(uploadId);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);}); }catch(e){ console.warn('Gagal menghapus file offline:',e); }
}
async function* readPendingUploads(){
  const db=await openOfflineFileDb();
  const read=(method,key)=>new Promise((resolve,reject)=>{
    const store=db.transaction(OFFLINE_FILE_STORE,'readonly').objectStore(OFFLINE_FILE_STORE);
    const request=method==='keys'?store.getAllKeys():store.get(key);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  const ids=await read('keys');
  for(const id of ids){
    const record=await read('get',id);
    if(record)yield record;
  }
}
let retryIndexedDbUploadsRunning=false;
async function retryIndexedDbUploads(){
  if(retryIndexedDbUploadsRunning || !currentUser || !appInitializedAfterAuth || !navigator.onLine || !Array.isArray(rows)) return;
  const ownerEpoch=authEpoch;
  retryIndexedDbUploadsRunning=true;
  try {
  const now=Date.now();
  for await(const rec of readPendingUploads()){
    if(ownerEpoch!==authEpoch||!currentUser)break;
    if(rec.owner && rec.owner!==currentUser.username)continue;
    if(Number(rec.nextRetryAt||0)>now) continue;
    if(pendingUploadFiles.has(rec.uploadId) && !rec.nextRetryAt) continue; // currently being uploaded in this tab
    const type=String(rec.type||'evidence');
    const row=rec.opdId?rows.find(r=>String(r.id)===String(rec.opdId)):null;
    if(!row && type!=='pemda_workbook_evidence') continue;
    try{
      let result=null;
      // R2 already confirmed the object. Drive delivery is owned exclusively by
      // the durable D1 outbox + Queue consumer + scheduled dispatcher. The browser
      // must never create a second Drive retry or contend for the worker lease.
      if(rec.r2Key){
        pendingUploadFiles.delete(rec.uploadId);
        await deletePendingUploadFromIndexedDB(rec.uploadId);
        if(type==='workbook_evidence' && workbookEvidenceRow && String(workbookEvidenceRow.id)===String(rec.opdId)){
          await loadWorkbookEvidenceFiles(workbookEvidenceRow).catch(()=>{}); wbRender();
        }else if(type==='pemda_workbook_evidence'){
          await loadPemdaPmEvidenceFiles().catch(()=>{});
        }else if(type==='lhe_evidence' && String(lheUi?.opdId||'')===String(rec.opdId)){
          await loadLheFollowups().catch(()=>{});
        }else if(type==='report' && row && document.getElementById('reportUploadModal')?.classList.contains('active')){
          const fresh=await callServerWithRetry('getReportFiles',{opdId:row.id,year:rec.year||currentYear,reportType:rec.reportType||'pm_spip'},1).catch(()=>null);
          if(Array.isArray(fresh?.reports)) setReportListForRow(row,rec.reportType||'pm_spip',fresh.reports);
          renderReportUploadList(row,rec.reportType||'pm_spip');
        }else if(type==='rtp' && row && document.getElementById('rtpEvidenceModal')?.classList.contains('active')){
          const fresh=await callServerWithRetry('getRtpEvidence',{opdId:row.id,year:rec.year||currentYear},1).catch(()=>null);
          if(Array.isArray(fresh?.rtpEvidence)) row.rtpEvidence=fresh.rtpEvidence;
          renderRtpEvidenceList(row);
        }else if(type==='evidence' && row){
          const fileArray=ensureEvidenceFileArray(row.subunsurs=row.subunsurs||{},rec.subCode,rec.paramId,rec.level);
          const existing=fileArray.find(x=>x&&typeof x==='object'&&x.uploadId===rec.uploadId);
          if(existing){existing.syncStatus='retrying';existing.r2Key=rec.r2Key;}
          renderFileList(row,rec.subCode,rec.paramId,rec.level);
        }
        continue;
      }else if(type==='report'){
        result=await uploadReportFileClient(row,rec.reportType||'pm_spip',rec.file,rec.uploadId);
      }else if(type==='workbook_evidence'){
        result=await callServerWithRetry('uploadFile',{__binaryFile:rec.file,opdId:rec.opdId,opdName:rec.opdName||row.opd||'OPD',year:rec.year||currentYear,validThroughYear:rec.validThroughYear||rec.year||currentYear,sourceModel:'workbook',evidenceKey:rec.evidenceKey,targetCode:rec.targetCode,subunsur:rec.subCode,paramId:rec.paramId,grade:rec.grade,level:String(rec.level),fileName:rec.fileName,fileType:rec.fileType,uploadId:rec.uploadId},3);
      }else if(type==='rtp'){
        result=await callServerWithRetry('uploadRtpEvidence',{__binaryFile:rec.file,opdId:rec.opdId,opdName:rec.opdName||row.opd||'OPD',year:rec.year||currentYear,folderName:rec.folderName||'Evidence RTP',fileName:rec.fileName,fileType:rec.fileType,uploadId:rec.uploadId},3);
      }else if(type==='lhe_evidence'){
        result=await callServerWithRetry('uploadLheEvidence',{__binaryFile:rec.file,opdId:rec.opdId,year:rec.year||currentYear,followupId:rec.followupId,fileName:rec.fileName,fileType:rec.fileType,uploadId:rec.uploadId},3);
      }else if(type==='pemda_workbook_evidence'){
        result=await callServerWithRetry('uploadPemdaWorkbookEvidence',{__binaryFile:rec.file,year:rec.year||currentYear,targetCode:rec.targetCode,subunsur:rec.subCode,paramId:rec.paramId,evidenceKey:rec.evidenceKey,grade:rec.grade,level:String(rec.level),subunsurName:rec.subunsurName,paramName:rec.paramName,fileName:rec.fileName,fileType:rec.fileType,uploadId:rec.uploadId},3);
      }else{
        result=await uploadFile(row,rec.subCode,rec.paramId,rec.level,rec.file,rec.uploadId,rec.validThroughYear||rec.year||currentYear);
      }

      if(result?.r2Saved && result?.r2Key){
        pendingUploadFiles.delete(rec.uploadId);
        await deletePendingUploadFromIndexedDB(rec.uploadId);
        if(type==='report' && row){
          const list=reportListForRow(row,rec.reportType||'pm_spip');
          const existing=list.find(x=>x&&x.uploadId===rec.uploadId);
          if(existing){const driveDone=result?.syncStatus==='done'&&!!result?.gdriveId;Object.assign(existing,{gdriveId:driveDone?result.gdriveId:(existing.gdriveId||null),syncStatus:driveDone?'done':'retrying',storage:driveDone?'R2 + Google Drive':'R2 + Google Drive (menunggu verifikasi)',syncError:null});}
          setReportListForRow(row,rec.reportType||'pm_spip',list);
        }else if(type==='rtp' && row){
          const refreshed=await callServerWithRetry('getRtpEvidence',{opdId:row.id,year:rec.year||currentYear},1).catch(()=>null);
          if(Array.isArray(refreshed?.rtpEvidence))row.rtpEvidence=refreshed.rtpEvidence;
        }else if(type==='lhe_evidence' && row && String(lheUi?.opdId||'')===String(row.id)){
          await loadLheFollowups().catch(()=>{});
        }else if(type==='pemda_workbook_evidence'){
          await loadPemdaPmEvidenceFiles().catch(()=>{});
        }
      }else{
        rec.r2Key=null;
        rec.url=result?.url||result?.file?.url||rec.url||'';
        rec.lastError=result?.driveError||result?.message||'Menunggu konfirmasi R2 dan Google Drive';
        const attempt=Number(rec.retryCount||0)+1;rec.retryCount=attempt;
        rec.nextRetryAt=Date.now()+Math.min(300000,1500*Math.pow(2,Math.min(attempt,8)))+Math.floor(Math.random()*1000);
        await savePendingUploadToIndexedDB(rec);
      }
      if(type==='evidence' && row){
        const fileArray=ensureEvidenceFileArray(row.subunsurs=row.subunsurs||{},rec.subCode,rec.paramId,rec.level);
        const existing=fileArray.find(x=>x&&typeof x==='object'&&x.uploadId===rec.uploadId);
        if(existing){existing.syncStatus=result?.syncStatus||'retrying';existing.gdriveId=result?.gdriveId||existing.gdriveId||null;existing.r2Key=result?.r2Key||rec.r2Key||existing.r2Key;}
        renderFileList(row,rec.subCode,rec.paramId,rec.level);
      }else if(type==='report' && row){renderReportUploadList(row,rec.reportType||'pm_spip');}
      else if(type==='rtp' && row){renderRtpEvidenceList(row);}
      else if(type==='workbook_evidence' && workbookEvidenceRow && String(workbookEvidenceRow.id)===String(rec.opdId)){await loadWorkbookEvidenceFiles(workbookEvidenceRow).catch(()=>{});wbRender();}
      render();
    }catch(e){
      const attempt=Number(rec.retryCount||0)+1;rec.retryCount=attempt;
      const delay=Math.min(300000,1500*Math.pow(2,Math.min(attempt,8)))+Math.floor(Math.random()*1000);
      rec.nextRetryAt=Date.now()+delay;rec.lastError=e?.message||String(e);
      await savePendingUploadToIndexedDB(rec);
      console.warn('Retry upload offline gagal; akan mencoba lagi otomatis:',rec.uploadId,e);
    }
  }
  } catch(error) {console.warn('Antrean file lokal belum dapat dibaca:',error.message);} finally { retryIndexedDbUploadsRunning=false; }
}

// ===== TEMPLATE KERTAS KERJA PM TERINTEGRASI (embedded, no network fetch) =====

// ============================================================
// PERUBAHAN KEAMANAN: TAMBAHKAN FUNGSI ESCAPE HTML
// ============================================================
// ====== VERIFIKASI INSPEKTORAT EVIDENCE ======
// Bobot persentase dibuat eksplisit agar mudah disesuaikan tanpa menyentuh
// alur upload. Diterima = penuh, Diterima dengan Catatan = sebagian,
// Dikembalikan/Belum Diverifikasi = 0.
const VERIFICATION_WEIGHTS = Object.freeze({
  diterima: 1,
  diterima_catatan: 0.75,
  dikembalikan: 0,
  '': 0,
  pending: 0
});
const VERIFICATION_LABELS = Object.freeze({
  diterima: 'Diterima',
  diterima_catatan: 'Diterima dengan Catatan',
  dikembalikan: 'Dikembalikan',
  '': 'Belum Diverifikasi',
  pending: 'Belum Diverifikasi'
});

function normalizeVerification(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  // Evidence workbook stores its status at verificationStatus, while legacy/RTP
  // evidence stores it inside verification.status. Accept both formats.
  const rawStatus = v.status ?? v.verificationStatus ?? v.verification_status ?? '';
  const status = Object.prototype.hasOwnProperty.call(VERIFICATION_LABELS, String(rawStatus || '')) ? String(rawStatus || '') : '';
  return {
    examinerName: String(v.examinerName || v.namaPemeriksa || v.verificationExaminer || v.verification_examiner || '').trim(),
    note: String(v.note || v.catatanPemeriksa || v.verificationNote || v.verification_note || '').trim(),
    status,
    verifiedAt: v.verifiedAt || v.verificationAt || v.verification_at || null,
    updatedAt: v.updatedAt || v.updated_at || null
  };
}

// Count actual file records only. Empty objects/status-only placeholders must not
// inflate the dashboard denominator. Older records with a URL or filename remain valid.
function isUploadedDocumentRecord(file) {
  if (typeof file === 'string') return file.trim().length > 0;
  if (!file || typeof file !== 'object' || Array.isArray(file)) return false;
  const identityFields = ['uploadId','upload_id','url','fileUrl','file_url','r2Key','r2_key','gdriveId','gdrive_id','filePath','file_path','path'];
  if (identityFields.some(key => String(file[key] || '').trim() && String(file[key]).trim() !== '#')) return true;
  const name = String(file.fileName || file.file_name || file.name || '').trim();
  return Boolean(name && !/^file$/i.test(name));
}

function verificationStatusLabel(status) {
  return VERIFICATION_LABELS[String(status || '')] || VERIFICATION_LABELS[''];
}
function verificationStatusClass(status) {
  return ['diterima','diterima_catatan','dikembalikan'].includes(String(status || '')) ? String(status) : 'pending';
}
function verificationScoreFromStatus(status) {
  return Math.round((Number(VERIFICATION_WEIGHTS[String(status || '')] || 0)) * 100);
}

function getVerificationScore(file) {
  const v = normalizeVerification(file?.verification || file);
  return verificationScoreFromStatus(v.status);
}

function getFileVerificationSummary(files) {
  const arr = Array.isArray(files) ? files.filter(isUploadedDocumentRecord) : [];
  const summary = {
    total: arr.length,
    verified: 0,
    accepted: 0,
    withNotes: 0,
    returned: 0,
    percentage: 0,
    progress: 0
  };
  if (!arr.length) return summary;
  let scoreSum = 0;
  arr.forEach(file => {
    const v = normalizeVerification(file?.verification || file);
    const status = v.status;
    const verified = ['diterima','diterima_catatan','dikembalikan'].includes(status);
    if (verified) summary.verified++;
    if (status === 'diterima') summary.accepted++;
    else if (status === 'diterima_catatan') summary.withNotes++;
    else if (status === 'dikembalikan') summary.returned++;
    scoreSum += getVerificationScore(file);
  });
  summary.percentage = Math.round((scoreSum / arr.length) * 100) / 100;
  summary.progress = Math.round((summary.verified / arr.length) * 10000) / 100;
  return summary;
}

function getAllStructureEvidenceFiles(row) {
  const out = [];
  const source = row?.subunsurs || {};
  const subs = Object.keys(SUBUNSUR_DATA || {});
  const paramSource = PARAM_LIST.length ? PARAM_LIST : subs.flatMap(subCode =>
    (SUBUNSUR_DATA[subCode]?.params || []).map(param => ({subCode, paramId:String(param.id)}))
  );
  paramSource.forEach(param => {
    const item = source?.[param.subCode]?.[param.paramId];
    for (let lv = 1; lv <= 5; lv++) {
      const files = item?.['files' + lv];
      if (Array.isArray(files)) out.push(...files);
      else if (typeof files === 'string') {
        try { const parsed = JSON.parse(files); if (Array.isArray(parsed)) out.push(...parsed); } catch (_) {}
      }
    }
  });
  return out;
}

function getRowStructureVerificationSummary(row) {
  return getFileVerificationSummary(getAllStructureEvidenceFiles(row));
}

function getRtpEvidenceVerificationSummary(row) {
  return getFileVerificationSummary(Array.isArray(row?.rtpEvidence) ? row.rtpEvidence : []);
}

// Ringkasan KPI dokumen verifikasi: seluruh evidence yang memang memiliki
// mekanisme verifikasi Inspektorat (Evidence Struktur & Proses + Evidence RTP).
// Persentase dihitung berdasarkan JUMLAH DOKUMEN, bukan rata-rata persentase OPD:
// dokumen terverifikasi / seluruh dokumen yang di-upload x 100.
function getRowDocumentVerificationSummary(row) {
  // Dashboard aggregate is based on uploaded workbook files registered by the
  // server, plus real Evidence RTP file records. Legacy parameter placeholders
  // and empty JSON objects are excluded from the denominator.
  const workbookSummary = row?.workbookEvidenceSummary || {};
  const structureTotal = Math.max(0, Number(workbookSummary.totalFiles) || 0);
  const structureReviewedRaw = Number(workbookSummary.reviewedFiles ?? workbookSummary.verifiedFiles) || 0;
  const structureReviewed = Math.min(structureTotal, Math.max(0, structureReviewedRaw));
  const rtpFiles = Array.isArray(row?.rtpEvidence) ? row.rtpEvidence : [];
  const rtpSummary = getFileVerificationSummary(rtpFiles);
  const total = structureTotal + rtpSummary.total;
  const verified = structureReviewed + rtpSummary.verified;
  const accepted = Math.min(structureTotal, Number(workbookSummary.verifiedFiles) || 0) + rtpSummary.accepted;
  const withNotes = Math.min(structureTotal, Number(workbookSummary.withNotesFiles) || 0) + rtpSummary.withNotes;
  const returned = Math.min(structureTotal, Number(workbookSummary.returnedFiles) || 0) + rtpSummary.returned;
  const summary = {
    total, verified, accepted, withNotes, returned,
    structureTotal, structureReviewed,
    rtpTotal: rtpSummary.total, rtpReviewed: rtpSummary.verified,
    percentage: total ? Math.round((verified / total) * 10000) / 100 : 0,
    progress: total ? Math.round((verified / total) * 10000) / 100 : 0
  };
  return {
    ...summary,
    documentPercentage: total ? Math.round((verified / total) * 10000) / 100 : 0
  };
}

function verificationStatusOptions(current='') {
  return `<option value="" style="background:#f8fafc;color:#475569" ${current === '' ? 'selected' : ''}>Belum Diverifikasi · 0%</option>
    <option value="diterima" style="background:#f0fdf4;color:#166534" ${current === 'diterima' ? 'selected' : ''}>Diterima · 100%</option>
    <option value="diterima_catatan" style="background:#fffbeb;color:#92400e" ${current === 'diterima_catatan' ? 'selected' : ''}>Diterima dengan Catatan · 75%</option>
    <option value="dikembalikan" style="background:#fff7f7;color:#b91c1c" ${current === 'dikembalikan' ? 'selected' : ''}>Dikembalikan · 0%</option>`;
}

function formatVerificationDate(value) {
  if (!value) return '';
  try { return new Date(value).toLocaleString('id-ID', { dateStyle:'medium', timeStyle:'short' }); }
  catch (_) { return String(value); }
}

function updateStructureVerificationTableSummary(row) {
  if (!row) return;
  const summary = getRowStructureVerificationSummary(row);
  const el = document.querySelector(`.structure-evidence-summary[data-id="${CSS.escape(String(row.id))}"]`);
  if (el) {
    el.innerHTML = `${summary.percentage.toFixed(0)}%<small>${summary.total} file</small>`;
    el.title = `Persentase verifikasi evidence: ${summary.percentage.toFixed(2)}%. Diterima ${summary.accepted}, catatan ${summary.withNotes}, dikembalikan ${summary.returned}.`;
  }
}

function updateRtpVerificationTableSummary(row) {
  if (!row) return;
  const summary = getRtpEvidenceVerificationSummary(row);
  const el = document.querySelector(`.rtp-evidence-summary[data-id="${CSS.escape(String(row.id))}"]`);
  if (el) {
    el.innerHTML = `${summary.percentage.toFixed(0)}%<small>${summary.total} file</small>`;
    el.title = `Persentase verifikasi Evidence RTP: ${summary.percentage.toFixed(2)}%. Diterima ${summary.accepted}, catatan ${summary.withNotes}, dikembalikan ${summary.returned}.`;
  }
}

async function saveEvidenceVerification(row, subCode, paramId, level, uploadId, controls) {
  if (!row || !uploadId) throw new Error('Identitas file verifikasi tidak ditemukan.');
  const examinerName = String(controls?.name?.value || '').trim();
  const note = String(controls?.note?.value || '').trim();
  const status = String(controls?.status?.value || '');
  if (!status) throw new Error('Pilih hasil verifikasi terlebih dahulu.');
  if (!examinerName) throw new Error('Nama pemeriksa wajib diisi.');
  if ((status === 'diterima_catatan' || status === 'dikembalikan') && !note) {
    throw new Error('Catatan pemeriksa wajib diisi untuk status ini.');
  }
  const saveBtn = controls?.button;
  if (saveBtn) { saveBtn.disabled = true; setUiLabel(saveBtn,'clock','Menyimpan...'); }
  try {
    const d = await callServerWithRetry('saveEvidenceVerification', {
      opdId: row.id, year: currentYear, subunsur: subCode, paramId, level, uploadId,
      examinerName, note, status
    }, 3);
    const item = row.subunsurs?.[subCode]?.[paramId]?.['files' + level];
    const fileObj = Array.isArray(item) ? item.find(x => x && typeof x === 'object' && x.uploadId === uploadId) : null;
    if (fileObj) fileObj.verification = d.verification || { examinerName, note, status, verifiedAt: new Date().toISOString() };
    if(d?.structureProcessBreakdown?.source==='verified_evidence_only'){
      row.structureProcessBreakdown=d.structureProcessBreakdown;
      row.nilaiStrukturProses=Number(d.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;
      row.strukturProsesStatus=d.strukturProsesStatus||row.strukturProsesStatus;
    }
    renderFileList(row, subCode, paramId, level);
    const rowSummary = getRowStructureVerificationSummary(row);
    row.structureVerificationSummary = rowSummary;
    updateStructureVerificationTableSummary(row);
    render();
    return d;
  } finally {
    if (saveBtn) { saveBtn.disabled = false; setUiLabel(saveBtn,'save','Simpan Verifikasi'); }
  }
}

async function saveRtpEvidenceVerification(row, uploadId, controls) {
  if (!row || !uploadId) throw new Error('Identitas file verifikasi tidak ditemukan.');
  const examinerName = String(controls?.name?.value || '').trim();
  const note = String(controls?.note?.value || '').trim();
  const status = String(controls?.status?.value || '');
  if (!status) throw new Error('Pilih hasil verifikasi terlebih dahulu.');
  if (!examinerName) throw new Error('Nama pemeriksa wajib diisi.');
  if ((status === 'diterima_catatan' || status === 'dikembalikan') && !note) {
    throw new Error('Catatan pemeriksa wajib diisi untuk status ini.');
  }
  const saveBtn = controls?.button;
  if (saveBtn) { saveBtn.disabled = true; setUiLabel(saveBtn,'clock','Menyimpan...'); }
  try {
    const d = await callServerWithRetry('saveRtpEvidenceVerification', {
      opdId: row.id, year: currentYear, uploadId, examinerName, note, status
    }, 3);
    const fileObj = (row.rtpEvidence || []).find(x => x && typeof x === 'object' && x.uploadId === uploadId);
    if (fileObj) fileObj.verification = d.verification || { examinerName, note, status, verifiedAt: new Date().toISOString() };
    renderRtpEvidenceList(row);
    updateRtpVerificationTableSummary(row);
    render();
    return d;
  } finally {
    if (saveBtn) { saveBtn.disabled = false; setUiLabel(saveBtn,'save','Simpan Verifikasi'); }
  }
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ====== PANGGIL SERVER ======
// PERUBAHAN KEAMANAN: GANTI VERSI SEBELUMNYA DENGAN VERSI AMAN INI
const apiReadRequests=new Map();
// Two concurrent binary requests per tab. Only file bodies enter this queue.
// Small saves and refreshes stay independent, and wait time does not consume
// the request timeout. A queued file must never start under another session.
const uploadWaiters=[];
let uploadsRunning=0;
const UPLOAD_CONCURRENCY=2;
function runUploadQueue(){
  while(uploadsRunning<UPLOAD_CONCURRENCY && uploadWaiters.length){
    const {token,action,params,resolve,reject}=uploadWaiters.shift();
    if(!token || token!==kawalTabSession()){
      reject(new Error('Sesi berubah. Masuk kembali dengan akun pengunggah untuk melanjutkan.'));
      continue;
    }
    uploadsRunning++;
    callServerRequest(action,params).then(resolve,reject).finally(()=>{
      uploadsRunning--;
      runUploadQueue();
    });
  }
}
function enqueueUpload(action,params){
  return new Promise((resolve,reject)=>{
    uploadWaiters.push({token:kawalTabSession(),action,params,resolve,reject});
    runUploadQueue();
  });
}

const apiDedupeReads=new Set(['getData','getPemdaWorkflow','getPemdaKkPmWorkbook','getBpkpOfficialScore','getSetdaCompilation','getReportFiles','getRtpEvidence','getYears','getSubunsurData','getWorkbookEvidenceFiles','getQaApipData','getKkMasterSheetRows']);
function callServer(action,params={}){
  if(params?.__binaryFile instanceof File || params instanceof FormData)return enqueueUpload(action,params);
  const dedupe=apiDedupeReads.has(action);
  const key=dedupe?JSON.stringify([kawalTabSession(),currentUser?.username||'',action,params]):'';
  if(dedupe&&apiReadRequests.has(key))return apiReadRequests.get(key);
  const job=callServerRequest(action,params);
  if(dedupe){apiReadRequests.set(key,job);job.finally(()=>{if(apiReadRequests.get(key)===job)apiReadRequests.delete(key);}).catch(()=>{});}
  return job;
}
async function callServerRequest(action, params = {}) {
  const functionUrl='/myCloudinaryHandler';
  const readOnlyActions=new Set(['getYears','getData','getSubunsurData','getKkSheets','getRtpKkSheets','getRtpEvidence','getReportFiles','listBackups','getPemdaWorkflow','getPemdaWorkflowAudit','getPemdaKkPmWorkbook']);
  const isForm=params instanceof FormData;
  const isBinary=params && params.__binaryFile instanceof File;
  const cleanParams=isBinary ? Object.fromEntries(Object.entries(params).filter(([k])=>k!=='__binaryFile')) : params;
  const method=(isForm||isBinary)?'POST':((params.fileData||params.rows||!readOnlyActions.has(action))?'POST':'GET');
  const controller=new AbortController();
  const authRequest=['login','authMe','logout','verifyAccess'].includes(action);
  const readRequest=apiDedupeReads.has(action)||readOnlyActions.has(action)||action.startsWith('get');
  const timeoutMs=authRequest?20000:(readRequest?30000:180000);
  const timeout=setTimeout(()=>controller.abort(),timeoutMs);
  const requestFetch=(url,options)=>fetch(url,{...options,headers:{...options.headers,'X-Kawal-Tab-Session':kawalTabSession()},signal:controller.signal,credentials:'same-origin'});
  const makeRequest=()=>{
    if(method==='POST'){
      if(isBinary){
        const query=new URLSearchParams({action,...cleanParams}).toString();
        return requestFetch(`${functionUrl}?${query}`,{method:'POST',headers:{'Content-Type':params.__binaryFile.type||'application/octet-stream','X-Upload-Id':params.uploadId||'','X-File-Name':params.fileName||params.__binaryFile.name||'evidence'},body:params.__binaryFile});
      }
      return requestFetch(functionUrl,{method:'POST',headers:isForm?{}:{'Content-Type':'application/json'},body:isForm?params:JSON.stringify({action,...params})});
    }
    const queryParams = new URLSearchParams({action,...params});
    // getData/getSubunsurData must always be authoritative; never allow an old
    // browser/CDN cache to put a previous 0/default value back into the UI.
    queryParams.set('_ts', String(Date.now()));
    const query=queryParams.toString();
    return requestFetch(`${functionUrl}?${query}`,{method:'GET', cache:'no-store', headers:{'Cache-Control':'no-cache'}});
  };
  try{return await makeRequest().then(async response=>{
    const text=await response.text();
    let data=null;
    try{data=JSON.parse(text);}catch{}
    if(!response.ok){
      const msg=(data&&data.message)||text.slice(0,200)||`HTTP ${response.status}`;
      const err=new Error(`HTTP ${response.status}: ${msg}`);
      err.status=response.status;
      if(response.status===429 || response.status===503){
        const hint=response.headers?.get('Retry-After');
        const ms=hint && (/^\d+$/.test(hint)?Number(hint)*1000:Date.parse(hint)-Date.now());
        if(Number.isFinite(ms)&&ms>0)err.retryAfterMs=ms;
      }
      err.transient=[408,425,429,500,502,503,504].includes(response.status) || (action==='createKkPmSheets' && data?.code==='WORKBOOK_SYNC_IN_PROGRESS');
      err.data=data;
      throw err;
    }
    if(!data)throw new Error('Server error: '+text.substring(0,200));
    if(data&&data.status==='error'){
      const err=new Error(data.message||'Server error');
      err.status=response.status;
      err.data=data;
      throw err;
    }
    return data;
  });}catch(error){
    if(error.name==='AbortError'){
      const err=new Error(authRequest?'Pemeriksaan akun melewati 20 detik. Silakan coba lagi. Jika berulang, periksa layanan Cloudflare.':readRequest?'Pemuatan data melewati 30 detik. Silakan muat ulang data.':'Waktu permintaan habis. Periksa status penyimpanan sebelum mengulangi.');
      err.code='REQUEST_TIMEOUT';err.transient=readRequest;throw err;
    }
    throw error;
  }finally{clearTimeout(timeout);}
}


async function callServerWithRetry(action, params={}, retries=2){
  const session=kawalTabSession();
  let lastError;
  for(let attempt=0;attempt<=retries;attempt++){
    if(attempt>0 && session!==kawalTabSession())throw new Error('Sesi telah berganti. Silakan periksa status penyimpanan.');
    try{return await callServer(action,params);}catch(err){
      lastError=err;
      if(!err.transient || attempt===retries)throw err;
      const lockRetryMs=err?.data?.code==='WORKBOOK_SYNC_IN_PROGRESS'?Math.min(5000,Math.max(1000,Number(err.data.retryAfterSeconds||3)*1000)):0;
      // Long delays are handled by the existing durable/offline retry mechanisms.
      if(err.retryAfterMs>60000)throw err;
      const delay=Math.max(lockRetryMs,err.retryAfterMs||0,500*2**attempt);
      const retryDelay=delay+Math.floor(Math.random()*Math.min(1500,delay*.5));
      await new Promise(r=>setTimeout(r,retryDelay));
    }
  }
  throw lastError;
}


// ====== VERIFIKASI PASSWORD ======
async function verifyAccess(password) {
  try {
    const result = await callServer('verifyAccess', { password });
    return result.status === 'success';
  } catch (e) {
    console.error(e);
    return false;
  }
}

async function verifyDelete(password) {
  try {
    const result = await callServer('verifyDelete', { password });
    return result.status === 'success';
  } catch (e) {
    console.error(e);
    return false;
  }
}

// ====== NAVIGASI VIEW ======
let opdUnlocked = false;

function showDashboard() {
  document.getElementById('dashboardView').classList.remove('hidden');
  document.getElementById('opdListView').classList.add('hidden');
  selectAppView('btnDashboardNav');
  document.getElementById('btnAdd').style.display = 'none';
  document.getElementById('btnBackup').style.display = 'none';
  document.getElementById('btnClear').style.display = 'none';
  document.getElementById('btnDeleteYear').style.display = 'none';
  document.getElementById('btnAddYear').style.display = 'none';
  updateKpisLocal();
}

function showOpdList() {
  if (!opdUnlocked) {
    document.getElementById('opdAccessOverlay').style.display = 'flex';
    return;
  }
  document.getElementById('dashboardView').classList.add('hidden');
  document.getElementById('opdListView').classList.remove('hidden');
  selectAppView('btnOpdListNav');
  const isAdmin=currentUser?.role==='admin';
  ['btnAdd','btnBackup','btnClear','btnDeleteYear','btnAddYear'].forEach(id=>{const e=document.getElementById(id);if(e)e.style.display=isAdmin?'inline-block':'none';});
  render();
}

// ====== LOGIN SERVER-SIDE SESUAI ROLE ======
async function finishLogin(user){
  const loginEpoch=authEpoch;
  currentUser=user||null;opdUnlocked=!!currentUser;
  const badge=document.getElementById('currentUserLabel');
  if(badge){badge.style.display=currentUser?'inline-block':'none';badge.textContent=currentUser?`${currentUser.displayName||currentUser.username} · ${String(currentUser.role||'').toUpperCase()}`:'';}
  const logout=document.getElementById('btnLogout');if(logout)logout.style.display=currentUser?'inline-block':'none';
  const accountNav=document.getElementById('btnAccountManagementNav');if(accountNav)accountNav.style.display=currentUser?.role==='admin'?'inline-flex':'none';
  const pemdaNav=document.getElementById('btnPemdaWorkflow');if(pemdaNav)pemdaNav.style.display=currentUser?'inline-flex':'none';
  const pemdaPmNav=document.getElementById('btnPemdaPmKk');if(pemdaPmNav)pemdaPmNav.style.display=(currentUser&&['admin','irban','auditor','ppupd','bpkp'].includes(String(currentUser.role||'')))?'inline-flex':'none';
  document.getElementById('opdAccessOverlay').style.display='none';
  document.getElementById('loadingOverlay').classList.remove('hidden');
  await initializeAppAfterAuth();
  if(loginEpoch!==authEpoch||currentUser!==user)return;
  if(currentUser?.role==='opd'||currentUser?.scoped)showOpdList();else showDashboard();
}
document.getElementById('btnOpdAccess').addEventListener('click', async function() {
  const username=document.getElementById('opdAccessUsername')?.value.trim()||'';
  const password=document.getElementById('opdAccessPassword').value;
  const errorDiv=document.getElementById('opdAccessError');
  if(this.disabled)return;
  const attempt=++authEpoch;
  const button=this;button.disabled=true;button.textContent='Memeriksa akun…';
  errorDiv.style.display='none';
  try{
    let result;
    if(username){result=await callServer('login',{username,password});}
    else{result=await callServer('login',{username:'',password});}
    if(attempt!==authEpoch)return;
    if(result?.status==='success'&&result.user){sessionStorage.setItem(TAB_SESSION_KEY,result.tabSession||'');button.textContent='Memuat dashboard…';await finishLogin(result.user);}
    else throw new Error(result?.message||'Username atau password tidak sesuai.');
  }catch(err){
    errorDiv.textContent=err.message||'Login gagal.';errorDiv.style.display='block';errorDiv.style.background='#fee2e2';errorDiv.style.color='#dc2626';
  }finally{button.disabled=false;button.textContent='Masuk';}
});
document.getElementById('opdAccessPassword').addEventListener('keyup',(e)=>{if(e.key==='Enter')document.getElementById('btnOpdAccess').click();});
document.getElementById('opdAccessUsername')?.addEventListener('keyup',(e)=>{if(e.key==='Enter')document.getElementById('btnOpdAccess').click();});

// Toggle tampil/sembunyikan password khusus akses Daftar OPD.
const toggleOpdAccessPassword = document.getElementById('toggleOpdAccessPassword');
const opdAccessPasswordInput = document.getElementById('opdAccessPassword');
const toggleOpdAccessPasswordIcon = document.getElementById('toggleOpdAccessPasswordIcon');
if (toggleOpdAccessPassword && opdAccessPasswordInput) {
  toggleOpdAccessPassword.addEventListener('click', function () {
    const showing = opdAccessPasswordInput.type === 'text';
    opdAccessPasswordInput.type = showing ? 'password' : 'text';
    toggleOpdAccessPassword.setAttribute('aria-pressed', String(!showing));
    toggleOpdAccessPassword.setAttribute('aria-label', showing ? 'Tampilkan password' : 'Sembunyikan password');
    if (toggleOpdAccessPasswordIcon) {
      toggleOpdAccessPasswordIcon.innerHTML = showing
        ? '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>'
        : '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><path d="M3 3l18 18"></path>';
    }
    opdAccessPasswordInput.focus();
  });
}
document.getElementById('btnOpdAccessCancel').addEventListener('click', function() {
  const username=document.getElementById('opdAccessUsername');const password=document.getElementById('opdAccessPassword');
  if(username)username.value='';if(password)password.value='';
  const err=document.getElementById('opdAccessError');if(err){err.textContent='';err.style.display='none';}
  document.getElementById('opdAccessOverlay').style.display='flex';
  username?.focus();
});
document.getElementById('btnLogout')?.addEventListener('click',async()=>{
  authEpoch++;apiReadRequests.clear();
  clearTimeout(offlineFlushTimer);clearTimeout(modalDraftTimer);clearTimeout(saveTimer);
  offlineSaveQueue=[];
  appInitializedAfterAuth=false;
  pendingUploadFiles.clear();
  workbookBackgroundSyncAt.clear();
  displayedYear=null;
  bpkpScoreLoadedAt=0;bpkpOfficialScore=null;dashboardMode='internal';
  document.getElementById('opdSearch').value='';
  document.getElementById('tableBody').replaceChildren();
  try{await callServer('logout',{});}catch(e){console.warn('Logout server:',e.message);}finally{sessionStorage.removeItem(TAB_SESSION_KEY);}
  closeRealtimeSocket();currentUser=null;opdUnlocked=false;appInitializedAfterAuth=false;rows=[];
  document.getElementById('setdaDialog')?.remove();
  for(const id of ['setdaEntry','setdaDashboardPanel','pemdaSetdaPanel']) {
    const panel=document.getElementById(id);if(panel)panel.hidden=true;
  }
  document.getElementById('btnSetdaPartsNav').style.display='none';
  const pemdaNav=document.getElementById('btnPemdaWorkflow');if(pemdaNav)pemdaNav.style.display='none';
  const pemdaPmNav=document.getElementById('btnPemdaPmKk');if(pemdaPmNav)pemdaPmNav.style.display='none';
  const accountNav=document.getElementById('btnAccountManagementNav');if(accountNav)accountNav.style.display='none';
  closePemdaPmDashboard();
  const badge=document.getElementById('currentUserLabel');if(badge)badge.style.display='none';
  document.getElementById('btnLogout').style.display='none';
  document.getElementById('loadingOverlay').classList.add('hidden');
  document.getElementById('opdAccessOverlay').style.display='flex';
  document.getElementById('opdAccessPassword').value='';document.getElementById('opdAccessUsername').value='';
});

// ====== LOAD TAHUN ======
async function loadYears(options={}) {
  try {
    let years = await callServer('getYears');
    const select = document.getElementById('yearSelect');
    select.innerHTML = '';
    if (!years || years.length === 0) years = [currentYear];
    const calendarYear=String(new Date().getFullYear());
    const uniqueYears = [...new Set([...(Array.isArray(years)?years:[]).map(String),calendarYear])].sort((a,b) => b.localeCompare(a));
    uniqueYears.forEach(year => {
      const option = document.createElement('option');
      option.value = year;
      option.textContent = year;
      select.appendChild(option);
    });
    // On a fresh calendar year, prefer the current year even before historical rows
    // exist. The backend seeds the year record and getData ensures the default OPD rows.
    if (!uniqueYears.includes(currentYear)) currentYear=calendarYear;
    select.value=currentYear;
  } catch (e) {
    console.error('Gagal memuat tahun:', e);
    if(options.throwOnError)throw e;
  }
}

// ====== NILAI WORKBOOK TERHITUNG (READ-ONLY) ======
function computedWorkbookOf(row){
  return (row && row.computedWorkbook && typeof row.computedWorkbook==='object') ? row.computedWorkbook : {};
}
function computedValueOf(row,key){
  const cv=computedWorkbookOf(row).values||{};
  const computedKeys=new Set(['nilaiMaturitas','mri','iepk','nilaiKapabilitasApip']);
  const v=computedKeys.has(key) ? cv[key] : (cv[key] ?? row?.[key]);
  const n=Number(v);
  return Number.isFinite(n)&&n>0?n:null;
}
function computedDisplay(row,key){
  const v=computedValueOf(row,key); return v==null?'—':v.toFixed(2);
}
function computedTitle(row,key){
  const cv=computedWorkbookOf(row); const cell=cv?.cells?.[key] || ({nilaiMaturitas:'KKLEAD_SPIP!I11',mri:'KKLEAD_SPIP!I68',iepk:'KKLEAD_SPIP!I85',nilaiKapabilitasApip:'KKLEAD_SPIP!I106'}[key]||'');
  const source=cv?.source||'formula workbook';
  return (cv?.status==='ok'?`Otomatis dari ${source} · ${cell}`:(cv?.error?`Belum tersinkron: ${cv.error}`:`Belum tersinkron · sumber ${source} · ${cell}`));
}
async function syncKkComputedValues(row, silent=false){
  if(!row?.id)return null;
  try{
    const epoch=authEpoch, year=currentYear;
    const res=await callServerWithRetry('syncKkComputedValues',{opdId:row.id,year,background:silent},2);
    if(epoch!==authEpoch||year!==currentYear||res?.status==='stale')return null;
    if(res?.computed){
      const before={nilaiMaturitas:row.nilaiMaturitas,mri:row.mri,iepk:row.iepk,nilaiKapabilitasApip:row.nilaiKapabilitasApip,source:row.computedWorkbook?.source,spreadsheetId:row.computedWorkbook?.spreadsheetId,status:row.computedWorkbook?.status};
      row.computedWorkbook=res.computed;
      const v=res.computed.values||{};
      row.nilaiMaturitas=Number.isFinite(Number(v.nilaiMaturitas))&&Number(v.nilaiMaturitas)>0?Number(v.nilaiMaturitas):null;
      row.mri=Number.isFinite(Number(v.mri))&&Number(v.mri)>0?Number(v.mri):null;
      row.iepk=Number.isFinite(Number(v.iepk))&&Number(v.iepk)>0?Number(v.iepk):null;
      row.nilaiKapabilitasApip=Number.isFinite(Number(v.nilaiKapabilitasApip))&&Number(v.nilaiKapabilitasApip)>0?Number(v.nilaiKapabilitasApip):null;
      const changed=['nilaiMaturitas','mri','iepk','nilaiKapabilitasApip'].some(k=>Number(before[k]??0)!==Number(row[k]??0)) || before.source!==res.computed.source || before.spreadsheetId!==res.computed.spreadsheetId || before.status!==res.computed.status;
      if(changed&&!silent)render(new Set([String(row.id)]));
      return res.computed;
    }
  }catch(err){ if(!silent) console.warn('Sinkronisasi nilai workbook gagal:',err); }
  return null;
}
let computedSyncBusy=false;
async function backgroundSyncKkComputedValues(){
  if(computedSyncBusy || !Array.isArray(rows) || !rows.length)return;
  computedSyncBusy=true;
  const epoch=authEpoch, year=currentYear;
  try{
    // Batasi dua OPD sekaligus agar tidak menekan API Google Sheets/Cloudflare saat dashboard besar.
    for(let i=0;i<rows.length;i+=2){
      if (document.hidden || !currentUser || epoch!==authEpoch || currentYear!==year) {
        workbookBackgroundSyncAt.delete(String(year));
        break;
      }
      const chunk=rows.slice(i,i+2).filter(r=>{
        const source=r?.kkPmData?.workbook?.workbookSpreadsheetId || r?.kkPmData?.workbookSpreadsheetId ||
          r?.kkData?.workbookSpreadsheetId || r?.kkData?.spreadsheetId;
        const last=r?.computedWorkbook;
        const age=Date.now()-Number(last?.syncedAt);
        return source && !(last?.spreadsheetId===source && last.status==='ok' && age>=0 && age<60000);
      });
      if(!chunk.length)continue;
      const before=chunk.map(r=>({id:r.id,vals:{nilaiMaturitas:r.nilaiMaturitas,mri:r.mri,iepk:r.iepk,nilaiKapabilitasApip:r.nilaiKapabilitasApip},source:r.computedWorkbook?.source,spreadsheetId:r.computedWorkbook?.spreadsheetId,status:r.computedWorkbook?.status}));
      await Promise.all(chunk.map(r=>syncKkComputedValues(r,true)));
      const changed=chunk.some(r=>{const b=before.find(x=>x.id===r.id)||{};return ['nilaiMaturitas','mri','iepk','nilaiKapabilitasApip'].some(k=>Number(b.vals?.[k]??0)!==Number(r[k]??0)) || b.source!==r.computedWorkbook?.source || b.spreadsheetId!==r.computedWorkbook?.spreadsheetId || b.status!==r.computedWorkbook?.status;});
      if(changed && year===currentYear && epoch===authEpoch) {
        const ids=chunk.map(r=>String(r.id));
        if(dashboardBusy()) ids.forEach(id=>scheduleRealtimeRefresh('Nilai workbook',id));
        else render(new Set(ids));
      }
    }
  }finally{computedSyncBusy=false;}
}

// Don't read every OPD's Google Sheets each time the UI changes or reloads.
// Each browser/year runs at most once every 15 minutes, staggered to reduce
// thundering herds from many operators opening the dashboard simultaneously.
const workbookBackgroundSyncAt=new Map();
let workbookBackgroundSyncTimer=null;
function scheduleBackgroundWorkbookSync(){
  const year=String(currentYear),now=Date.now();
  if(document.hidden||workbookBackgroundSyncTimer||now-(workbookBackgroundSyncAt.get(year)||0)<900000)return;
  workbookBackgroundSyncTimer=setTimeout(()=>{
    workbookBackgroundSyncTimer=null;
    if(!currentUser||document.hidden||String(currentYear)!==year)return;
    workbookBackgroundSyncAt.set(year, Date.now());
    backgroundSyncKkComputedValues().catch(err=>console.warn('Penyegaran workbook tertunda:',err));
  },5000+Math.floor(Math.random()*15000));
}

// ====== LOAD DATA ======
function normalizeDashboardRow(r){
  const row = {
    ...r,
    nilaiMaturitas:(r.nilaiMaturitas??null),
    nilaiKapabilitasApip:(r.nilaiKapabilitasApip??null),
    mri:(r.nilaiMRI??r.mri??null),
    iepk:(r.nilaiIEPK??r.iepk??null),
    computedWorkbook:r.computedWorkbook||{},
    workbookEvidenceSummary:r.workbookEvidenceSummary||{totalFiles:0,evidenceGroups:0,verifiedFiles:0,reviewedFiles:0,syncedFiles:0},
    rtp:r.rtp||'Belum',
    status:r.status||'Belum',
    assessmentStatus:r.assessment_status||r.assessmentStatus||'Belum Mengisi',
    evidence:r.evidence||'Belum',
    qaApip:r.qaApip||'Belum',
    kkData:r.kkData||{},
    kkRtpData:r.kkRtpData||{},
    kkPmData:r.kkPmData||{},
    kkPmSummary:r.kkPmSummary||{total:183,evaluated:0,na:0,pending:183,sum:0,percentage:0,completion:0,status:'Belum'},
    rtpEvidence:Array.isArray(r.rtpEvidence)?r.rtpEvidence:[],
    rtpEvidenceFolder:r.rtpEvidenceFolder||'Evidence RTP',
    pmSpipReports:Array.isArray(r.pmSpipReports)?r.pmSpipReports:[],
    pmSpipFolder:r.pmSpipFolder||'Laporan Hasil PM SPIP',
    rrRtpReports:Array.isArray(r.rrRtpReports)?r.rrRtpReports:[],
    rrRtpFolder:r.rrRtpFolder||'Laporan Pemantauan RR_RTP',
    strukturProsesStatus:r.strukturProsesStatus||'Belum'
  };
  const bd = getRowStructureProcessBreakdown(row);
  row.nilaiStrukturProses = bd.value;
  row.sa = row.nilaiStrukturProses;
  row.structureProcessBreakdown = bd;
  return row;
}

function compareDashboardRows(a,b){ const x=(Number(computedValueOf(b,'nilaiMaturitas'))||0)-(Number(computedValueOf(a,'nilaiMaturitas'))||0); return x || (parseFloat(b.nilaiStrukturProses)||0)-(parseFloat(a.nilaiStrukturProses)||0); }

let displayedYear = null;
const dashboardLoads=new Map();
function loadData(options={}){
  if(!currentUser)return Promise.resolve();
  const key=JSON.stringify([authEpoch,currentUser.username,document.getElementById('yearSelect').value]);
  if(dashboardLoads.has(key))return dashboardLoads.get(key);
  const job=loadDataOnce(options).finally(()=>{if(dashboardLoads.get(key)===job)dashboardLoads.delete(key);});
  dashboardLoads.set(key,job);return job;
}
async function loadDataOnce(options={}) {
  const requestEpoch=authEpoch,requestUser=currentUser,revision=++dashboardRevision;
  const status = document.getElementById('saveStatus');
  setUiLabel(status,'clock','Memuat data...');
  const year = document.getElementById('yearSelect').value;
  const previousRows = Array.isArray(rows) ? rows : [];
  const newYear = displayedYear && year !== displayedYear;
  if (newYear) {
    rows = [];
    render();
  }
  currentYear = year;
  if(year!==bpkpScoreLoadedYear)bpkpOfficialScore=null;
  document.getElementById('currentYearLabel').textContent = year;
  if (realtimeConnectingYear !== String(year)) connectRealtime();
  
  try {
    const data = await callServer('getData', { year, format:'dashboard-v2' });
    if(requestEpoch!==authEpoch||requestUser!==currentUser||year!==document.getElementById('yearSelect').value)return;
    if(!Array.isArray(data))throw new Error('Format data dashboard tidak valid.');
    if(options.background && (dashboardBusy()||revision!==dashboardRevision)){
      status.textContent='';
      scheduleRealtimeRefresh('Perubahan saat memuat');
      return;
    }
    rows = data.map(normalizeDashboardRow).sort(compareDashboardRows);
    displayedYear = year;
    applyOfflineQueueToRows();
    setUiLabel(status,'check','Data dimuat');
    setTimeout(() => { if(status.textContent==='Data dimuat')status.textContent=''; }, 1500);
    render();
    setDashboardMode(dashboardMode);
    // Optional KPI and Google Sheets refresh happen *after* the screen is ready.
    loadBpkpOfficialScore(!options.background).catch(err=>console.warn('KPI BPKP belum diperbarui:',err));
    scheduleBackgroundWorkbookSync();
  } catch (e) {
    if(requestEpoch!==authEpoch||requestUser!==currentUser||year!==document.getElementById('yearSelect').value)return;
    setUiLabel(status,'alert',e.message);
    console.error(e);
    // Preserve same-year data on errors. Never display another year's rows as editable.
    rows = newYear ? [] : previousRows;
    applyOfflineQueueToRows();
    if(!options.background)render();
    if(options.throwOnError)throw e;
  }
}

// ====== FUNGSI: Hitung SA berdasarkan 43 total parameter ======
function getStructureProcessBreakdown(subunsurs) {
  return getRowStructureProcessBreakdown({subunsurs:subunsurs||{}});
}

// Nilai Struktur dan Proses memakai 43 parameter master sebagai denominator;
// hanya level evidence yang diterima/diterima dengan catatan dihitung.
function getRowStructureProcessBreakdown(row) {
  // The server score is authoritative and represents accepted evidence only.
  // Never replace it with a self-selected input level from parameterLevels.
  const authoritative=row?.structureProcessBreakdown;
  if(authoritative&&authoritative.source==='verified_evidence_only'&&Number.isFinite(Number(authoritative.value))){
    const total=Math.max(0,Number(authoritative.totalParams)||PARAM_LIST.length||43);
    const verified=Math.max(0,Number(authoritative.verifiedParams??authoritative.selectedParams)||0);
    return {...authoritative,totalParams:total,selectedParams:verified,verifiedParams:verified,sumLevels:Number(authoritative.sumLevels)||0,value:Math.max(0,Number(authoritative.value)||0),byLevel:authoritative.byLevel||{1:0,2:0,3:0,4:0,5:0}};
  }
  // Compatibility fallback for older API snapshots: compute from files with an
  // accepted verification decision; level selectors alone never contribute.
  const master=Array.isArray(PARAM_LIST)&&PARAM_LIST.length?PARAM_LIST:Object.entries(SUBUNSUR_DATA||{}).flatMap(([subCode,info])=>(info?.params||[]).map(param=>({subCode,paramId:param.id})));
  const b={totalParams:master.length||43,selectedParams:0,verifiedParams:0,sumLevels:0,byLevel:{1:0,2:0,3:0,4:0,5:0}};
  for(const param of master){
    let maxLevel=0;
    for(let level=1;level<=5;level++){
      const files=row?.subunsurs?.[param.subCode]?.[param.paramId]?.['files'+level];
      if(!Array.isArray(files))continue;
      if(files.some(file=>{const status=normalizeVerification(file?.verification||file).status;return status==='diterima'||status==='diterima_catatan';}))maxLevel=level;
    }
    if(maxLevel>0){b.selectedParams++;b.verifiedParams++;b.sumLevels+=maxLevel;b.byLevel[maxLevel]++;}
  }
  b.value=b.totalParams?Math.round((b.sumLevels/b.totalParams)*100)/100:0;
  b.source='verified_evidence_only';
  return b;
}

function calculateSA(row) {
  return getRowStructureProcessBreakdown(row).value;
}

// ====== HITUNG KPI LOKAL ======
function updateKpisLocal(){
  const total = rows.length;
  const avgFilled = field => { const a=rows.map(r=>Number(computedValueOf(r,field))).filter(v=>Number.isFinite(v)&&v>0); return a.length?a.reduce((x,y)=>x+y,0)/a.length:0; };
  const pct=(n,d)=>d?Math.round(n/d*100):0;
  const struktur = rows.map(r=>Number(getRowStructureProcessBreakdown(r).value)||0);
  const maturitas = rows.map(r=>Number(computedValueOf(r,'nilaiMaturitas'))||0).filter(v=>v>0);
  const mri = rows.map(r=>Number(computedValueOf(r,'mri'))||0).filter(v=>v>0);
  const iepk = rows.map(r=>Number(computedValueOf(r,'iepk'))||0).filter(v=>v>0);
  const kap = rows.filter(r=>assessmentOrgProfile(r)==='INSPEKTORAT').map(r=>Number(computedValueOf(r,'nilaiKapabilitasApip'))||0).filter(v=>v>0);
  const qaSummaries=rows.map(r=>r.qaApipSummary||{total:0,evaluated:0,na:0,pending:0,sum:0,percentage:0,completion:0,status:'Belum'});
  // KPI is a weighted aggregate across the whole QA scope, not an average of
  // OPD percentages. This prevents a small OPD with one completed item from
  // pulling the overall KPI to 100%.
  const qaTotalFiles=qaSummaries.reduce((sum,s)=>sum+Math.max(0,Number(s.total)||0),0);
  const qaScoreSum=qaSummaries.reduce((sum,s)=>sum+Math.max(0,Number(s.sum)||0),0);
  const qaApip=qaTotalFiles?Math.round(Math.min(qaTotalFiles,qaScoreSum)/qaTotalFiles*10000)/100:0;
  const qaApipFilled=qaSummaries.filter(s=>Number(s.evaluated||0)+Number(s.na||0)>0).length;
  const qaEvidenceFiles=rows.reduce((sum,r)=>sum+Number(r.qaApipSummary?.evidenceFiles||0),0);
  const status=rows.filter(r=>r.status==='Selesai').length, rtp=rows.filter(r=>r.rtp==='Selesai').length, ev=rows.filter(r=>getFileVerificationSummary(r.rtpEvidence).total>0).length;

  const documentSummaries = rows.map(getRowDocumentVerificationSummary);
  const totalDocuments = documentSummaries.reduce((sum,s)=>sum+s.total,0);
  const verifiedDocuments = documentSummaries.reduce((sum,s)=>sum+s.verified,0);
  const structureDocuments = documentSummaries.reduce((sum,s)=>sum+s.structureTotal,0);
  const rtpDocuments = documentSummaries.reduce((sum,s)=>sum+s.rtpTotal,0);
  const verificationDocumentsPct = pct(verifiedDocuments,totalDocuments);

  applyKpis({
    rataStrukturProses:total ? struktur.reduce((a,b)=>a+b,0)/total : 0,
    rataMaturitas:avgFilled('nilaiMaturitas'),
    rataMRI:avgFilled('mri'),
    rataIEPK:avgFilled('iepk'),
    rataKapabilitasApip:avgFilled('nilaiKapabilitasApip'),
    qaApip:Math.round(qaApip*100)/100, qaApipFilled, qaEvidenceFiles, statusSelesai:pct(status,total), rtpSelesai:pct(rtp,total), evidenceRtp:pct(ev,total),
    verifikasiDokumen:verificationDocumentsPct, totalDocuments, verifiedDocuments, structureDocuments, rtpDocuments,
    total, strukturCount:total, maturitasCount:maturitas.length, mriCount:mri.length, iepkCount:iepk.length, kapabilitasCount:kap.length,
    statusSelesaiCount:status,rtpSelesaiCount:rtp,evidenceRtpCount:ev
  });
  updateAssessmentProgress();
}
function updateAssessmentProgress(){
  const valid=['Selesai Verifikasi'];
  const done=rows.filter(r=>valid.includes(String(r.assessmentStatus||r.assessment_status||'Belum Mengisi'))).length;
  const total=rows.length;const pct=total?Math.round(done/total*100):0;
  const label=document.getElementById('assessmentProgressText');const bar=document.getElementById('assessmentProgressBar');
  if(label)label.textContent=`${pct}% · ${done} dari ${total} OPD selesai verifikasi`;
  if(bar)bar.style.width=`${pct}%`;
}
function applyKpis(k){const t=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=v;},b=(id,v)=>{const e=document.getElementById(id);if(e)e.style.width=Math.max(0,Math.min(100,v))+'%';};t('kpiStrukturProses',k.rataStrukturProses.toFixed(2));b('kpiStrukturProsesBar',k.rataStrukturProses/5*100);t('kpiStrukturProsesNote',k.total+' OPD');t('kpiMaturitas',k.rataMaturitas.toFixed(2));b('kpiMaturitasBar',k.rataMaturitas/5*100);t('kpiMaturitasNote',k.maturitasCount+' OPD terisi');t('kpiMRI',k.rataMRI.toFixed(2));b('kpiMRIBar',k.rataMRI/5*100);t('kpiMRINote',k.mriCount+' OPD terisi');t('kpiIEPK',k.rataIEPK.toFixed(2));b('kpiIEPKBar',k.rataIEPK/5*100);t('kpiIEPKNote',k.iepkCount+' OPD terisi');t('kpiKapabilitasApip',k.rataKapabilitasApip.toFixed(2));b('kpiKapabilitasApipBar',k.rataKapabilitasApip/5*100);t('kpiKapabilitasApipNote',k.kapabilitasCount+' OPD terisi');t('kpiQaApip',Number(k.qaApip||0).toFixed(2)+'%');b('kpiQaApipBar',k.qaApip);t('kpiQaApipNote',k.qaEvidenceFiles+' dokumen evidence · '+k.qaApipFilled+' dari '+k.total+' OPD terisi');t('kpiStatusSelesai',k.statusSelesai+'%');b('kpiStatusSelesaiBar',k.statusSelesai);t('kpiStatusSelesaiNote',k.statusSelesaiCount+' dari '+k.total+' OPD');t('kpiRtpSelesai',k.rtpSelesai+'%');b('kpiRtpSelesaiBar',k.rtpSelesai);t('kpiRtpSelesaiNote',k.rtpSelesaiCount+' dari '+k.total+' OPD');t('kpiEvidenceRtp',k.evidenceRtp+'%');b('kpiEvidenceRtpBar',k.evidenceRtp);t('kpiEvidenceRtpNote',k.evidenceRtpCount+' dari '+k.total+' OPD');t('kpiVerifikasiDokumen',k.verifikasiDokumen+'%');b('kpiVerifikasiDokumenBar',k.verifikasiDokumen);t('kpiVerifikasiDokumenNote',`${k.verifiedDocuments} dari ${k.totalDocuments} dokumen · Struktur & Proses ${k.structureDocuments||0} · RTP ${k.rtpDocuments||0}`);applyDashboardModeToKpis();}

function applyDashboardModeToKpis(){
  const official=dashboardMode==='bpkp';
  const lbl=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
  const val=(id,value)=>{const el=document.getElementById(id);if(el)el.textContent=value;};
  const bar=(id,value)=>{const el=document.getElementById(id);if(el)el.style.width=Math.max(0,Math.min(100,Number(value)||0))+'%';};
  const card1=document.getElementById('kpi-card-1');if(card1)card1.style.display=official?'none':'';
  lbl('kpiMaturitasLabel',official?'Nilai SPIP Resmi Pemda (BPKP)':'Rata-rata Nilai Maturitas Penyelenggaraan SPIP Terintegrasi');
  lbl('kpiMRILabel',official?'Indeks MRI Resmi Pemda (BPKP)':'Rata-rata MRI');
  lbl('kpiIEPKLabel',official?'Indeks IEPK Resmi Pemda (BPKP)':'Rata-rata IEPK');
  lbl('kpiKapabilitasApipLabel',official?'Kapabilitas APIP Resmi — Inspektorat':'Kapabilitas APIP — Inspektorat (Pemda)');
  if(!official)return;
  const score=bpkpOfficialScore;
  const finalized=Number(score?.finalized||0)===1;
  const scoreVal=k=>finalized&&Number.isFinite(Number(score?.[k]))?Number(score[k]):null;
  const spip=scoreVal('spip'),mri=scoreVal('mri'),iepk=scoreVal('iepk'),apip=scoreVal('apip');
  val('kpiMaturitas',spip===null?'—':spip.toFixed(2));bar('kpiMaturitasBar',spip===null?0:spip/5*100);val('kpiMaturitasNote',finalized?'Nilai final resmi tingkat Pemda':'Belum ada nilai final BPKP');
  val('kpiMRI',mri===null?'—':mri.toFixed(2));bar('kpiMRIBar',mri===null?0:mri/5*100);val('kpiMRINote',finalized?'Nilai final resmi tingkat Pemda':'Belum ada nilai final BPKP');
  val('kpiIEPK',iepk===null?'—':iepk.toFixed(2));bar('kpiIEPKBar',iepk===null?0:iepk/5*100);val('kpiIEPKNote',finalized?'Nilai final resmi tingkat Pemda':'Belum ada nilai final BPKP');
  val('kpiKapabilitasApip',apip===null?'—':`Level ${Math.round(apip)}`);bar('kpiKapabilitasApipBar',apip===null?0:apip/5*100);val('kpiKapabilitasApipNote',finalized?`Nilai resmi Pemda · Inspektorat${score.updated_at?' · '+new Date(Number(score.updated_at)).toLocaleDateString('id-ID'):''}`:'Belum ada nilai final Kapabilitas APIP');
}

async function loadBpkpOfficialScore(force=false){
  const year=String(currentYear||document.getElementById('yearSelect')?.value||'2026');
  if(!force&&bpkpScoreLoadedYear===year&&Date.now()-bpkpScoreLoadedAt<60000){applyDashboardModeToKpis();return bpkpOfficialScore;}
  const epoch=authEpoch;
  try{
    const response=await callServer('getBpkpOfficialScore',{year});
    if(epoch!==authEpoch||String(currentYear)!==year)return null;
    bpkpOfficialScore=response.score||null;
    bpkpScoreLoadedAt=Date.now();
    bpkpScoreLoadedYear=year;
    setDashboardMode(dashboardMode);
    return bpkpOfficialScore;
  }
  catch(err){console.warn('Nilai resmi BPKP belum dapat dimuat:',err.message);return null;}
}
function setDashboardMode(mode){
  document.getElementById('dashboardView').dataset.mode = mode==='bpkp'?'bpkp':'internal';
  document.getElementById('modeInternalBtn').setAttribute('aria-pressed',String(mode!=='bpkp'));
  document.getElementById('modeBpkpBtn').setAttribute('aria-pressed',String(mode==='bpkp'));
  dashboardMode=mode==='bpkp'?'bpkp':'internal';const internal=document.getElementById('modeInternalBtn'),official=document.getElementById('modeBpkpBtn'),banner=document.getElementById('dashboardModeBanner');if(internal)internal.classList.toggle('active',dashboardMode==='internal');if(official)official.classList.toggle('active',dashboardMode==='bpkp');if(banner){banner.className='dashboard-mode-banner '+(dashboardMode==='bpkp'?(Number(bpkpOfficialScore?.finalized||0)===1?'official':'pending'):'internal');banner.textContent=dashboardMode==='internal'?'Nilai mandiri OPD masih berjalan. Nilai resmi Pemda tersedia pada Hasil Resmi BPKP.':(Number(bpkpOfficialScore?.finalized||0)===1?`Data Resmi Hasil Evaluasi BPKP RI Tahun ${currentYear} · Dicatat oleh ${bpkpOfficialScore.updated_by||'Admin Inspektorat'}${bpkpOfficialScore.updated_at?' · '+new Date(Number(bpkpOfficialScore.updated_at)).toLocaleDateString('id-ID'):''}`:`Mode hasil resmi BPKP — nilai Tahun ${currentYear} belum difinalisasi; nilai mandiri OPD tidak ditampilkan sebagai nilai resmi.`);}applyDashboardModeToKpis();}

// ====== SAVE DATA ======
function debounceSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveData, 800);
}
function syncData() { debounceSave(); }
async function saveData() {
  if (isSaving) { pendingSave = true; return; }
  isSaving = true;
  const status = document.getElementById('saveStatus');
  if (status) setUiLabel(status,'clock','Menyimpan...');
  const year = currentYear;
  try {
    if (!Array.isArray(rows)) rows = [];
    const fields = rows.map(({id,opd,evidence,qaApip,rtp,status})=>({id,opd,evidence,qaApip,rtp,status}));
    const result = await callServer('saveData', { rows: JSON.stringify(fields), year });
    if (result.status === 'error') throw new Error(result.message);
    if (status) setUiLabel(status,'check','Data tersimpan');
    updateKpisLocal();
    setTimeout(() => { if (status && status.textContent==='Data tersimpan') status.textContent = ''; }, 2000);
  } catch (err) {
    if (isNetworkError(err) || !navigator.onLine || err.transient) {
      queueCurrentRowsForAutosave(err.message || 'Koneksi bermasalah');
      if (status) status.textContent = `Tersimpan di perangkat — akan disinkronkan otomatis`;
      return;
    }
    if (status) setUiLabel(status,'alert',err.message);
    throw err;
  } finally {
    isSaving = false;
    if (pendingSave) { pendingSave = false; saveData(); }
  }
}

function getAssessmentEvidenceScopeSummary(row){
  const allowed=assessmentAllowedTargets(row||'');
  const raw=row?.workbookEvidenceSummary||{};const stats=raw.targetStats||{};
  const targetTotal={T1:43,T2:42,T3:43,T4:55};
  const scoped=allowed.reduce((out,target)=>{const v=stats[target]||{};out.groups+=Number(v.groups||0);out.files+=Number(v.files||0);out.verifiedFiles+=Number(v.verifiedFiles||0);out.totalParameters+=targetTotal[target]||0;return out;},{groups:0,files:0,verifiedFiles:0,totalParameters:0});
  // Legacy evidence made before target_code existed is still treated as T1 by the backend query.
  if(!Object.keys(stats).some(k=>Number(stats[k]?.groups||0)>0)&&scoped.files===0){scoped.groups=Number(raw.evidenceGroups||0);scoped.files=Number(raw.totalFiles||0);scoped.verifiedFiles=Number(raw.verifiedFiles||0);}
  return scoped;
}

// ====== RENDER TABEL ======
// Keep unaffected rows and their controls mounted during realtime updates.
function render(changedIds) {
  if (typeof renderSetdaEntry==='function') renderSetdaEntry();
  if (!Array.isArray(rows)) rows=[];
  updateKpisLocal();
  if (document.getElementById('opdListView').classList.contains('hidden')) return;
  const tbody = document.getElementById('tableBody');
  const empty = document.getElementById('emptyState');
  empty.style.display = rows.length ? 'none' : 'block';
  if (changedIds instanceof Set && tbody.children.length === rows.length) {
    const nodes = new Map(Array.from(tbody.rows, node => [node.dataset.opd, node]));
    for (const [index, row] of rows.entries()) {
      const id = String(row.id);
      let node = nodes.get(id);
      if (!node || changedIds.has(id)) {
        const template = document.createElement('template');
        template.innerHTML = dashboardRowHtml(row,index);
        const next = template.content.firstElementChild;
        if (node) node.replaceWith(next);
        node = next;
      }
      if (node !== tbody.children[index]) tbody.insertBefore(node,tbody.children[index]||null);
      const number = String(index+1);
      if (node.cells[0].textContent !== number) node.cells[0].textContent = number;
    }
    while(tbody.children.length>rows.length) tbody.lastElementChild.remove();
  } else {
    tbody.innerHTML = rows.map(dashboardRowHtml).join('');
  }
  filterOpdList();
}

function dashboardRowHtml(r,index) {
      const structureBreakdown = getRowStructureProcessBreakdown(r);
      const hasAuthoritativeLevels = r && r.parameterLevels && typeof r.parameterLevels === 'object';
      const struktur = hasAuthoritativeLevels ? Number(structureBreakdown.value || 0) : Number(r.nilaiStrukturProses ?? structureBreakdown.value) || 0;
      r.nilaiStrukturProses = struktur;
      r.sa = struktur;
      r.structureProcessBreakdown = structureBreakdown;
      const totalParams = PARAM_LIST.length || 43;
      const scopedEvidence = getAssessmentEvidenceScopeSummary(r);
      const countEvidence = Number(scopedEvidence.groups||0);
      const evidenceFiles = Number(scopedEvidence.files||0);
      const scopeTotal = Math.max(1,Number(structureBreakdown.totalParams||totalParams||43));
      const verifiedParams = Math.max(0,Number(structureBreakdown.verifiedParams??structureBreakdown.selectedParams)||0);
      const strukturStatus = verifiedParams >= scopeTotal ? 'Selesai' : (verifiedParams > 0 ? 'Proses' : 'Belum');
      let badgeClass = countEvidence >= scopeTotal ? 'badge-lengkap' : (countEvidence > 0 ? 'badge-sebagian' : 'badge-kosong');
      let badgeLabel = countEvidence >= scopeTotal ? `Lengkap (${countEvidence}/${scopeTotal})` : (countEvidence > 0 ? `Sebagian (${countEvidence}/${scopeTotal})` : `Belum (0/${scopeTotal})`);
      return `<tr data-opd="${escapeHtml(r.id)}">
        <td style="text-align:center;">${index + 1}</td>
        <td><div style="display:flex; align-items:center; gap:8px;"><span style="font-weight:500;">${escapeHtml(r.opd || 'Tanpa Nama')}</span>${currentUser?.role==='admin'?`<button class="btn-edit-name" data-id="${escapeHtml(r.id)}" title="Ubah Nama" aria-label="Ubah nama OPD" style="background:none;border:none;cursor:pointer;font-size:18px;padding:0;"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-edit"/></svg></button>`:''}</div></td>
        <td>${selectHtml(r.id,'assessmentStatus',r.assessmentStatus||'Belum Mengisi',['Belum Mengisi','Proses Pengisian','Proses Review','Selesai Verifikasi'])}</td>
        <td><div class="computed-value-cell" title="${escapeHtml(computedTitle(r,'nilaiMaturitas'))}">${computedDisplay(r,'nilaiMaturitas')}<small>otomatis</small></div></td>
        <td><div class="computed-value-cell" title="${escapeHtml(computedTitle(r,'mri'))}">${computedDisplay(r,'mri')}<small>otomatis</small></div></td>
        <td><div class="computed-value-cell" title="${escapeHtml(computedTitle(r,'iepk'))}">${computedDisplay(r,'iepk')}<small>otomatis</small></div></td>
        <td><div class="computed-value-cell" title="${escapeHtml(computedTitle(r,'nilaiKapabilitasApip'))}">${assessmentOrgProfile(r)==='INSPEKTORAT'?computedDisplay(r,'nilaiKapabilitasApip'):'—'}<small>${assessmentOrgProfile(r)==='INSPEKTORAT'?'khusus Inspektorat':'level Pemda'}</small></div></td>
        <td>${selectHtml(r.id,'status',r.status,['Selesai','Proses','Belum'])}</td>
        <td>${selectHtml(r.id,'evidence',r.evidence,['Lengkap','Sebagian','Belum'])}</td>
        <td>${selectHtml(r.id,'rtp',r.rtp,['Selesai','Belum'])}</td>
        <td><input class="auto-structure-value" type="number" data-id="${escapeHtml(r.id)}" value="${Number(struktur).toFixed(2)}" readonly aria-label="Nilai Struktur dan Proses otomatis" title="Otomatis dari evidence yang diterima, denominator 43 parameter"></td>
        <td><span class="badge ${strukturStatus==='Selesai'?'badge-lengkap':(strukturStatus==='Proses'?'badge-sebagian':'badge-kosong')}">${strukturStatus}</span></td>
        <td><span class="badge ${badgeClass}" title="Evidence Struktur & Proses workbook: 55 grup merged dari KK3.1–KK3.4">${badgeLabel}</span></td>
        <td><div class="evidence-cell"><button class="btn-detail" data-id="${escapeHtml(r.id)}" title="Evidence Struktur dan Proses"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-folder"/></svg></button><span class="structure-evidence-summary" data-id="${escapeHtml(r.id)}">${(evidenceFiles?(Number(scopedEvidence.verifiedFiles||0)/evidenceFiles*100):0).toFixed(0)}%<small>${evidenceFiles} file · ${countEvidence}/${scopeTotal} grup · ${assessmentAllowedTargets(r).join('+')}</small></span></div></td>
        <td><div class="qa-apip-table-cell"><button class="btn-qa-apip" data-id="${escapeHtml(r.id)}" aria-label="Penjaminan Kualitas APIP" title="Penjaminan Kualitas / Quality Assurance APIP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg></button><span class="qa-apip-table-summary" data-id="${escapeHtml(r.id)}">${Number(r.qaApipSummary?.percentage||0).toFixed(2)}%<small>${Number(r.qaApipSummary?.checked??r.qaApipSummary?.evaluated??0)}/${Number(r.qaApipSummary?.total??0)} file dinilai · ${Number(r.qaApipSummary?.evidenceFiles||0)} sumber</small></span></div></td>
        <td><button class="btn-kk" data-id="${escapeHtml(r.id)}" title="Buka Spreadsheet Kertas Kerja SPIP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-book"/></svg></button></td>
        <td><div class="kk-pm-table-cell"><button class="btn-kk-pm-spip" data-id="${escapeHtml(r.id)}" title="Buka Kertas Kerja PM SPIP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-note"/></svg></button><span class="kk-pm-table-summary" data-id="${escapeHtml(r.id)}">${Number(r.kkPmSummary?.percentage||0).toFixed(2)}%<small>${Number(r.kkPmSummary?.evaluated||0)}/${Number(r.kkPmSummary?.total||183)} parameter</small></span></div></td>
        <td><button class="btn-report-pm" data-id="${escapeHtml(r.id)}" title="Upload Laporan Hasil PM SPIP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-file"/></svg></button><div class="report-count pm">${Array.isArray(r.pmSpipReports)?r.pmSpipReports.length:0}</div></td>
        ${riskDashboardCells(r)}
        <td><button class="btn-kk-rtp" data-id="${escapeHtml(r.id)}" title="Buka Spreadsheet Kertas Kerja RTP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clipboard"/></svg></button></td>
        <td><button class="btn-report-rr" data-id="${escapeHtml(r.id)}" title="Upload Laporan Pemantauan RR_RTP"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-file"/></svg></button><div class="report-count rr">${Array.isArray(r.rrRtpReports)?r.rrRtpReports.length:0}</div></td>
        <td><div class="evidence-cell"><button class="btn-rtp-evidence" data-id="${escapeHtml(r.id)}" title="Evidence RTP dan alur verifikasi"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-upload"/></svg></button><span class="rtp-evidence-summary" data-id="${escapeHtml(r.id)}">${getRtpEvidenceVerificationSummary(r).percentage.toFixed(0)}%<small>${getRtpEvidenceVerificationSummary(r).total} file</small></span></div></td>
        <td><button class="btn-lhe-followup" data-id="${escapeHtml(r.id)}" title="Tindak Lanjut LHE SPIP tahun ${Number(currentYear)} dan ${Number(currentYear)-1}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-receipt"/></svg> <small>${Number(r.lheFollowupCount||0)} butir</small></button></td>
        <td>${currentUser?.role==='admin'?`<button class="del-btn" data-id="${escapeHtml(r.id)}" title="Hapus OPD" aria-label="Hapus OPD"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-trash"/></svg></button>`:''}</td>
      </tr>`;
}

function selectHtml(id, field, value, options) {
  const role=String(currentUser?.role||'');
  const canAssessment=['admin','irban'].includes(role);
  const canEdit=['admin','auditor','opd'].includes(role);
  const disabled=(field==='assessmentStatus'&&!canAssessment)||(['status','evidence','rtp'].includes(field)&&!canEdit);
  const opts = options.map(o => `<option value="${escapeHtml(o)}" ${o === value ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('');
  return `<select data-id="${escapeHtml(id)}" data-field="${field}" ${disabled?'disabled':''}>${opts}</select>`;
}

// Delegate once. Serialize edits per field without blocking other OPDs.
function showIndicator(target, text, className) {
  let ind = target.parentNode.querySelector('.save-indicator');
  if (!ind) {
    ind = document.createElement('span');
    ind.setAttribute('role','status');
    target.parentNode.appendChild(ind);
  }
  clearTimeout(ind.dismiss);
  setUiLabel(ind,className==='success'?'check':className==='error'?'alert':'clock',text);
  ind.className = 'save-indicator ' + className;
  if (className !== 'saving') ind.dismiss = setTimeout(()=>ind.remove(), 2400);
}

document.getElementById('tableBody').addEventListener('change', event => {
  const control = event.target.closest('select[data-id][data-field]');
  if (!control || control.disabled) return;
  const {id,field} = control.dataset;
  const row = rows.find(r=>String(r.id)===id);
  const assessment = field==='assessmentStatus';
  if (!row || !['assessmentStatus','status','evidence','rtp'].includes(field)) return;
  if (assessment && !['admin','irban'].includes(currentUser?.role)) return;
  const value = control.value, year = currentYear, epoch = authEpoch;
  const key = JSON.stringify([epoch,year,id,field]);
  const previous = fieldWrites.get(key);
  const state = previous?.state || {confirmed: row[field]};
  const action = assessment ? 'saveAssessmentStatus' : 'saveField';
  const payload = assessment ? {opdId:id,assessmentStatus:value,year} : {opdId:id,field,value,year};
  const relevant = () => authEpoch === epoch && currentYear === year && currentUser;
  row[field] = value;
  dashboardRevision++;
  updateKpisLocal();
  showIndicator(control,'Menyimpan…','saving');
  const job = (previous?.job || Promise.resolve()).then(async () => {
    if (authEpoch !== epoch || !currentUser) return;
    try {
      await callServerWithRetry(action,payload,assessment?2:3);
      state.confirmed = value;
      if (relevant() && fieldWrites.get(key)?.job===job) showIndicator(control,'Tersimpan','success');
    } catch (error) {
      if (authEpoch !== epoch) return;
      const offline = !assessment && (isNetworkError(error) || !navigator.onLine || error.transient);
      if (offline) {
        queueOfflineSave(action,payload,error.message);
        state.confirmed = value;
      }
      if (!relevant() || fieldWrites.get(key)?.job!==job) return;
      row[field] = control.value = state.confirmed;
      showIndicator(control, offline?'Tersimpan lokal':'Gagal disimpan',offline?'saving':'error');
      if (!offline) showWarning(error.message || 'Perubahan gagal disimpan.');
      updateKpisLocal();
    }
  }).finally(() => {
    if (fieldWrites.get(key)?.job===job) fieldWrites.delete(key);
    resumeDashboardRefresh();
  });
  fieldWrites.set(key,{job,state});
});

// ====== GRAFIK KPI – MODERN GRADIENT LINE CHART ======
const kpiGlowPlugin = {
  id: 'kpiGlow',
  beforeDatasetsDraw(chart) {
    if (!chart.config || chart.config.type !== 'line') return;
    const ctx = chart.ctx;
    ctx.save();
    ctx.shadowColor = 'rgba(79, 70, 229, 0.22)';
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 3;
  },
  afterDatasetsDraw(chart) {
    if (!chart.config || chart.config.type !== 'line') return;
    chart.ctx.restore();
  }
};

const exportLibraryPromises=new Map();
function ensureExportLibrary(which){
  const manifest={XLSX:'/vendor/xlsx.full.min.js?v=0.18.5',JSZip:'/vendor/jszip.min.js?v=3.10.1'};
  if(!Object.prototype.hasOwnProperty.call(manifest,which))return Promise.reject(new Error('Library ekspor tidak dikenali.'));
  if(window[which])return Promise.resolve(window[which]);
  if(exportLibraryPromises.has(which))return exportLibraryPromises.get(which);
  const promise=new Promise((resolve,reject)=>{
    const script=document.createElement('script');script.src=manifest[which];script.async=true;
    script.onload=()=>window[which]?resolve(window[which]):reject(new Error('Library '+which+' gagal dimuat.'));
    script.onerror=()=>reject(new Error('Jaringan tidak dapat membuka library '+which+'.'));
    document.head.appendChild(script);
  }).catch(err=>{exportLibraryPromises.delete(which);throw err;});
  exportLibraryPromises.set(which,promise);return promise;
}
let chartLibraryPromise=null;
function ensureChartLibrary(){
  if(window.Chart)return Promise.resolve(window.Chart);
  if(chartLibraryPromise)return chartLibraryPromise;
  chartLibraryPromise=new Promise((resolve,reject)=>{
    const el=document.createElement('script');
    el.src='https://cdn.jsdelivr.net/npm/chart.js@4.4.8/dist/chart.umd.min.js';
    el.async=true;el.onload=()=>window.Chart?resolve(window.Chart):reject(new Error('Pustaka grafik tidak tersedia.'));
    el.onerror=()=>reject(new Error('Jaringan tidak dapat memuat pustaka grafik.'));
    document.head.appendChild(el);
  }).catch(err=>{chartLibraryPromise=null;throw err;});
  return chartLibraryPromise;
}
async function showChart(type) {
  try{await ensureChartLibrary();}
  catch(err){alert('Grafik tidak dapat dibuka saat ini: '+err.message);return;}
  const titles={
    nilaiStrukturProses:'Nilai Struktur dan Proses per OPD',
    nilaiMaturitas:'Nilai Maturitas Penyelenggaraan SPIP Terintegrasi per OPD',
    rataMRI:'Nilai MRI per OPD',
    rataIEPK:'Nilai IEPK per OPD',
    nilaiKapabilitasApip:'Nilai Kapabilitas APIP per OPD',
    qaApip:'Persentase Hasil QA APIP per OPD',
    statusSelesai:'Persentase OPD Selesai (Status)',
    rtpSelesai:'Persentase RTP Selesai',
    evidenceRtp:'Persentase OPD dengan Evidence RTP',
    verifikasiDokumen:'Persentase Verifikasi Dokumen per OPD'
  };

  let labels=[];
  let data=[];
  let backgroundColor=[];
  let borderColor=[];
  let typeChart='bar';
  let totalCount=0;
  let countTrue=0;
  let countFalse=0;
  let verificationMeta=[];
  let qaMeta=[];

  if (!rows || rows.length===0) {
    alert('Data OPD belum tersedia!');
    return;
  }

  const isLineChart=['nilaiStrukturProses','nilaiMaturitas','rataMRI','rataIEPK','nilaiKapabilitasApip'].includes(type);
  const isVerificationByOpdChart=type==='verifikasiDokumen';
  const isQaByOpdChart=type==='qaApip';

  if (isLineChart) {
    let chartData=[...rows];
    const field=type==='nilaiStrukturProses'?'nilaiStrukturProses':type==='nilaiMaturitas'?'nilaiMaturitas':type==='rataMRI'?'mri':type==='rataIEPK'?'iepk':'nilaiKapabilitasApip';
    chartData.sort((a,b)=>(parseFloat(b[field])||0)-(parseFloat(a[field])||0));
    labels=chartData.map(r=>r.opd||'OPD Tanpa Nama');
    data=chartData.map(r=>Math.max(0,Math.min(5,parseFloat(r[field])||0)));
    typeChart='line';
  } else if (isVerificationByOpdChart) {
    const chartData=[...rows].map(r=>({row:r,summary:getRowDocumentVerificationSummary(r)}));
    chartData.sort((a,b)=>b.summary.documentPercentage-a.summary.documentPercentage);
    labels=chartData.map(x=>x.row.opd||'OPD Tanpa Nama');
    data=chartData.map(x=>Math.round(Math.max(0,Math.min(100,x.summary.documentPercentage))));
    verificationMeta=chartData.map(x=>({total:x.summary.total,verified:x.summary.verified}));
    typeChart='bar';
  } else if (type==='opdLevel3') {
    totalCount=rows.length;
    countTrue=rows.filter(r=>(parseFloat(r.sa)||0)>=3).length;
    countFalse=totalCount-countTrue;
    labels=['Level >= 3','Level < 3']; data=[countTrue,countFalse];
    backgroundColor=['#10b981','#e2e8f0']; borderColor=['#ffffff','#ffffff']; typeChart='pie';
  } else if (isQaByOpdChart) {
    // QA APIP sengaja menggunakan bentuk grafik BAR HORIZONTAL yang sama
    // dengan KPI Verifikasi Dokumen per OPD. Tidak memakai pie/doughnut.
    const chartData=[...rows].map(r=>({
      row:r,
      summary:r.qaApipSummary||{percentage:0,evaluated:0,checked:0,na:0,total:0,evidenceFiles:0}
    }));
    chartData.sort((a,b)=>(Number(b.summary.percentage)||0)-(Number(a.summary.percentage)||0));
    labels=chartData.map(x=>x.row.opd||'OPD Tanpa Nama');
    data=chartData.map(x=>Math.round(Math.max(0,Math.min(100,Number(x.summary.percentage)||0))*100)/100);
    qaMeta=chartData.map(x=>({
      total:Number(x.summary.total)||671,
      evaluated:Number(x.summary.evaluated)||0,
      na:Number(x.summary.na)||0,
      evidenceFiles:Number(x.summary.evidenceFiles)||0
    }));
    typeChart='bar';
  } else if (type==='statusSelesai') {
    totalCount=rows.length;
    countTrue=rows.filter(r=>r.status==='Selesai').length;
    countFalse=totalCount-countTrue;
    labels=['Selesai','Proses/Belum']; data=[countTrue,countFalse];
    backgroundColor=['#6366f1','#e2e8f0']; borderColor=['#ffffff','#ffffff']; typeChart='pie';
  } else if (type==='rtpSelesai') {
    totalCount=rows.length; countTrue=rows.filter(r=>r.rtp==='Selesai').length; countFalse=totalCount-countTrue;
    labels=['Selesai','Belum']; data=[countTrue,countFalse];
    backgroundColor=['#f97316','#e2e8f0']; borderColor=['#ffffff','#ffffff']; typeChart='pie';
  } else if (type==='evidenceRtp') {
    totalCount=rows.length; countTrue=rows.filter(r=>Array.isArray(r.rtpEvidence)&&r.rtpEvidence.length>0).length; countFalse=totalCount-countTrue;
    labels=['Terisi','Belum']; data=[countTrue,countFalse];
    backgroundColor=['#10b981','#e2e8f0']; borderColor=['#ffffff','#ffffff']; typeChart='pie';
  }

  document.getElementById('kpiChartTitle').textContent=titles[type]||'Grafik';
  document.getElementById('kpiChartModal').classList.add('active');

  if (chartInstance) {
    chartInstance.destroy();
    chartInstance=null;
  }

  const canvas=document.getElementById('kpiChartCanvas');
  const ctx=canvas.getContext('2d');
  const container=canvas.parentElement;

  if (isLineChart) {
    // Kanvas responsif: tidak lagi dipaksa 800x600 sehingga modal tetap proporsional.
    const chartWidth=Math.max(320, container.clientWidth-2);
    const chartHeight=430;
    canvas.width=chartWidth;
    canvas.height=chartHeight;
    canvas.style.width='100%';
    canvas.style.height=chartHeight+'px';
    canvas.style.minWidth='0';
    canvas.style.display='block';
    canvas.style.margin='0';
    container.style.overflow='hidden';

    // Gradient utama mengikuti identitas biru–ungu website.
    const fillGradient=ctx.createLinearGradient(0,0,0,chartHeight);
    fillGradient.addColorStop(0,'rgba(59,130,246,0.34)');
    fillGradient.addColorStop(0.42,'rgba(99,102,241,0.18)');
    fillGradient.addColorStop(1,'rgba(139,92,246,0.015)');

    const lineGradient=ctx.createLinearGradient(0,0,chartWidth,0);
    lineGradient.addColorStop(0,'#2563eb');
    lineGradient.addColorStop(0.45,'#4f46e5');
    lineGradient.addColorStop(1,'#7c3aed');

    chartInstance=new Chart(ctx,{
      type:'line',
      plugins:[kpiGlowPlugin],
      data:{
        labels,
        datasets:[{
          label:titles[type],
          data,
          fill:true,
          backgroundColor:fillGradient,
          borderColor:lineGradient,
          borderWidth:3.5,
          tension:0.42,
          cubicInterpolationMode:'monotone',
          pointRadius:3,
          pointHoverRadius:7,
          pointHitRadius:18,
          pointBackgroundColor:'#ffffff',
          pointBorderColor:'#4f46e5',
          pointBorderWidth:2.5,
          spanGaps:true
        }]
      },
      options:{
        responsive:false,
        maintainAspectRatio:false,
        interaction:{mode:'index',intersect:false},
        layout:{padding:{top:18,right:20,bottom:8,left:10}},
        plugins:{
          legend:{display:false},
          tooltip:{
            enabled:true,
            backgroundColor:'rgba(15,23,42,0.94)',
            titleColor:'#ffffff',
            bodyColor:'#e2e8f0',
            borderColor:'rgba(129,140,248,0.55)',
            borderWidth:1,
            padding:12,
            displayColors:false,
            cornerRadius:10,
            titleFont:{size:12,weight:'700'},
            bodyFont:{size:13,weight:'600'},
            callbacks:{
              title:items=>items.length?labels[items[0].dataIndex]:'',
              label:context=>`Nilai: ${Number(context.parsed.y||0).toFixed(2)}`
            }
          }
        },
        scales:{
          x:{
            grid:{display:false,drawBorder:false},
            border:{display:false},
            ticks:{
              color:'#64748b',
              autoSkip:true,
              maxTicksLimit:8,
              maxRotation:0,
              minRotation:0,
              padding:10,
              font:{size:10,weight:'600'},
              callback:function(value,index){
                const label=labels[index]||'';
                return label.length>18?label.slice(0,16)+'…':label;
              }
            }
          },
          y:{
            min:0,
            max:5,
            border:{display:false},
            grid:{color:'rgba(148,163,184,0.14)',drawBorder:false},
            ticks:{
              color:'#64748b',
              stepSize:1,
              padding:8,
              font:{size:11,weight:'600'},
              callback:value=>Number(value).toFixed(0)
            }
          }
        },
        animation:{
          duration:1700,
          easing:'easeOutQuart',
          y:{duration:1500,from:0},
          x:{duration:1200,from:0}
        },
        transitions:{
          active:{animation:{duration:350}}
        }
      }
    });
  } else if (isVerificationByOpdChart) {
    const chartWidth=Math.max(520, container.clientWidth-2);
    const chartHeight=Math.max(430, Math.min(620, 170 + labels.length * 24));
    canvas.width=chartWidth;
    canvas.height=chartHeight;
    canvas.style.width='100%';
    canvas.style.height=chartHeight+'px';
    canvas.style.minWidth='0';
    canvas.style.display='block';
    canvas.style.margin='0';
    container.style.overflow='auto';

    chartInstance=new Chart(ctx,{
      type:'bar',
      data:{labels,datasets:[{label:titles[type],data,backgroundColor:'#6366f1',borderColor:'#4f46e5',borderWidth:1.5,borderRadius:7,maxBarThickness:28}]},
      options:{
        responsive:false,
        maintainAspectRatio:false,
        indexAxis:'y',
        layout:{padding:{top:12,right:24,bottom:18,left:12}},
        interaction:{mode:'nearest',intersect:false},
        plugins:{
          legend:{display:false},
          tooltip:{backgroundColor:'#0f172a',position:'nearest',callbacks:{label:function(context){const m=verificationMeta[context.dataIndex]||{total:0,verified:0};return ` ${Number(context.parsed.x||0).toFixed(0)}% · ${m.verified} dari ${m.total} dokumen terverifikasi`;}}}
        },
        scales:{
          x:{min:0,max:100,border:{display:false},grid:{color:'rgba(148,163,184,0.14)'},ticks:{color:'#64748b',stepSize:20,font:{size:11,weight:'600'},callback:value=>Number(value)+'%'}},
          y:{border:{display:false},grid:{display:false},ticks:{color:'#334155',font:{size:10,weight:'600'},callback:function(value){const label=labels[value]||'';return label.length>34?label.slice(0,31)+'…':label;}}}
        },
        animation:{duration:1000,easing:'easeOutQuart'}
      }
    });
  } else if (isQaByOpdChart) {
    // QA APIP: bentuk wajib BAR HORIZONTAL seperti KPI Verifikasi Dokumen per OPD.
    // Branch ini terpisah agar renderer KPI lain tidak berubah.
    const chartWidth=Math.max(520, container.clientWidth-2);
    const chartHeight=Math.max(430, Math.min(900, 170 + labels.length * 24));
    canvas.width=chartWidth;
    canvas.height=chartHeight;
    canvas.style.width='100%';
    canvas.style.height=chartHeight+'px';
    canvas.style.minWidth='0';
    canvas.style.display='block';
    canvas.style.margin='0';
    container.style.overflow='auto';

    chartInstance=new Chart(ctx,{
      type:'bar',
      data:{
        labels,
        datasets:[{
          label:titles[type],
          data,
          backgroundColor:'#0f766e',
          borderColor:'#0f766e',
          borderWidth:1.5,
          borderRadius:7,
          maxBarThickness:28
        }]
      },
      options:{
        responsive:false,
        maintainAspectRatio:false,
        indexAxis:'y',
        layout:{padding:{top:12,right:24,bottom:18,left:12}},
        interaction:{mode:'nearest',intersect:false},
        plugins:{
          legend:{display:false},
          tooltip:{
            backgroundColor:'#0f172a',
            position:'nearest',
            padding:10,
            callbacks:{
              label:function(context){
                const m=qaMeta[context.dataIndex]||{total:671,evaluated:0,checked:0,na:0,evidenceFiles:0};
                return ` ${Number(context.parsed.x||0).toFixed(2)}% · ${m.evaluated}/${m.total} item dinilai · ${m.evidenceFiles} file evidence`;
              }
            }
          }
        },
        scales:{
          x:{
            min:0,
            max:100,
            border:{display:false},
            grid:{color:'rgba(148,163,184,0.14)'},
            ticks:{color:'#64748b',stepSize:20,font:{size:11,weight:'600'},callback:value=>Number(value)+'%'}
          },
          y:{
            border:{display:false},
            grid:{display:false},
            ticks:{color:'#334155',font:{size:10,weight:'600'},callback:function(value){const label=labels[value]||'';return label.length>34?label.slice(0,31)+'…':label;}}
          }
        },
        animation:{duration:1000,easing:'easeOutQuart'}
      }
    });
  } else {
    canvas.width=380;
    canvas.height=380;
    canvas.style.width='380px';
    canvas.style.height='380px';
    canvas.style.minWidth='0';
    canvas.style.display='block';
    canvas.style.margin='0 auto';
    container.style.overflow='hidden';

    chartInstance=new Chart(ctx,{
      type:'pie',
      data:{labels,datasets:[{label:titles[type],data,backgroundColor,borderColor,borderWidth:2}]},
      options:{
        responsive:false,
        maintainAspectRatio:false,
        layout:{padding:{bottom:20}},
        plugins:{
          legend:{display:true,position:'bottom',labels:{color:'#1e293b',usePointStyle:true,pointStyle:'circle',padding:15,font:{size:12,weight:'bold'}}},
          tooltip:{backgroundColor:'#0f172a',position:'nearest',callbacks:{label:function(context){let val=context.parsed;let percent=totalCount>0?Math.round((val/totalCount)*100):0;return ` ${val} OPD (${percent}%)`;}}}
        },
        scales:{x:{display:false},y:{display:false}},
        animation:{duration:1000,easing:'easeOutQuart'}
      }
    });
  }

  const chartContainer=document.querySelector('.chart-container.chart-scroll');
  if(chartContainer){chartContainer.scrollTop=0;chartContainer.scrollLeft=0;}
}

document.getElementById('kpiChartClose').addEventListener('click', function() {
  document.getElementById('kpiChartModal').classList.remove('active');
  if (chartInstance) {
    chartInstance.destroy();
    chartInstance = null;
  }
});

// ====== INISIALISASI SETELAH SESI SERVER TERVERIFIKASI ======
async function initializeAppAfterAuth(){
  if(appInitializedAfterAuth)return;
  if(appInitializationPromise)return appInitializationPromise;
  appInitializationPromise=initializeAppData().finally(()=>{appInitializationPromise=null;});
  return appInitializationPromise;
}
async function initializeAppData(){
  const initializeEpoch=authEpoch;
  const loadingOverlay=document.getElementById('loadingOverlay');
  const loadingFill=document.getElementById('loadingFill');
  const loadingPercent=document.getElementById('loadingPercent');
  const loadingStatus=document.getElementById('loadingStatus');
  const loadingError=document.getElementById('loadingError');
  function setProgress(pct,status){loadingFill.style.width=pct+'%';loadingPercent.textContent=Math.round(pct)+'%';loadingStatus.textContent=status;}
  loadingError.style.display='none';
  const timeoutId=setTimeout(()=>{loadingError.style.display='block';loadingError.textContent='Terlalu lama memuat data. Periksa server / koneksi internet Anda.';loadingStatus.textContent='Gagal memuat…';},15000);
  try{
    initOfflineAutosave();
    setProgress(12,'Memuat master dan tahun secara bersamaan…');
    const [subunsurData]=await Promise.all([callServer('getSubunsurData'),loadYears({throwOnError:true})]);
    if(initializeEpoch!==authEpoch)return;
    SUBUNSUR_DATA=subunsurData||{};
    PARAM_LIST=[];Object.keys(SUBUNSUR_DATA).forEach(subCode=>{SUBUNSUR_DATA[subCode].params.forEach(param=>PARAM_LIST.push({subCode,paramId:param.id,desc:param.desc,levels:param.levels}));});
    setProgress(65,'Memuat data sesuai hak akses…');await loadData({throwOnError:true});
    if(initializeEpoch!==authEpoch)return;
    appInitializedAfterAuth=true;
    if (offlineSaveQueue.length) scheduleOfflineFlush(100);
    retryIndexedDbUploads();
    clearTimeout(timeoutId);setProgress(100,'Selesai memuat data.');
    setTimeout(()=>{loadingOverlay.classList.add('hidden');},250);
  }catch(e){
    clearTimeout(timeoutId);if(initializeEpoch!==authEpoch)return;appInitializedAfterAuth=false;console.error('Inisialisasi gagal:',e);
    loadingError.style.display='block';loadingError.textContent='Terjadi kesalahan: '+e.message;loadingStatus.textContent='Gagal memuat data';
    document.getElementById('saveStatus').textContent=' '+e.message;
    loadingOverlay.classList.add('hidden');
    document.getElementById('opdAccessOverlay').style.display='flex';
    throw e;
  }finally{clearTimeout(timeoutId);}
}
(async function bootstrapAuth(){
  const overlay=document.getElementById('opdAccessOverlay');
  const loading=document.getElementById('loadingOverlay');
  const attempt=authEpoch;
  try{
    const me=await callServer('authMe',{});
    if(attempt!==authEpoch)return;
    if(me?.authenticated&&me.user){await finishLogin(me.user);}
    else{loading.classList.add('hidden');overlay.style.display='flex';document.getElementById('opdAccessUsername')?.focus();}
  }catch(err){if(attempt!==authEpoch)return;console.warn('Sesi belum tersedia:',err.message);loading.classList.add('hidden');overlay.style.display='flex';}
})();

// ====== EVENT NAVIGASI ======
document.getElementById('btnOpdListNav').addEventListener('click', showOpdList);
document.getElementById('btnDashboardNav').addEventListener('click', showDashboard);

// ====== MANAJEMEN AKUN OPD (D1 / HASH PASSWORD) ======
const accountRoleField=document.getElementById('accountRole');
const accountOpdField=document.getElementById('accountOpdField');
function populateAccountOpdOptions(){
  const select=document.getElementById('accountOpdName');if(!select)return;
  const selected=select.value;const seen=new Set();const list=(Array.isArray(rows)?rows:[]).map(r=>String(r.opd||'').trim()).filter(n=>{const k=n.toLocaleUpperCase('id-ID').replace(/[^A-Z0-9]+/g,' ').trim();if(!n||seen.has(k))return false;seen.add(k);return true;}).sort((a,b)=>a.localeCompare(b,'id'));
  select.innerHTML='<option value="">Pilih OPD yang ada</option>'+list.map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  if(list.includes(selected))select.value=selected;
}
function updateAccountRoleFields(){const role=String(accountRoleField?.value||'opd');if(accountOpdField)accountOpdField.style.display=role==='opd'?'block':'none';}
function accountRoleLabel(role){return ({admin:'Super Admin',auditor:'Auditor',ppupd:'PPUPD',opd:'Operator OPD',irban:'Irban',bpkp:'BPKP'})[role]||role;}
function accountScopeLabel(user){if(user.role==='admin')return 'Semua OPD + konfigurasi';if((user.opdNames||[]).includes('*')||(user.opdIds||[]).includes('*'))return 'Semua OPD (termasuk OPD baru)';const names=[...(user.opdNames||[])];if(names.length)return names.join(', ');if((user.opdIds||[]).length)return `ID: ${(user.opdIds||[]).join(', ')}`;return user.role==='opd'?'Cakupan OPD belum diatur':'Lintas OPD sesuai role';}
function accountDate(value){if(!value)return 'Belum pernah';try{return new Date(Number(value)).toLocaleString('id-ID');}catch{return '-';}}
function setAccountStatus(message,kind=''){const el=document.getElementById('accountUserStatus');if(el){el.textContent=message;el.style.color=kind==='error'?'#b91c1c':(kind==='success'?'#047857':'var(--text-secondary)');}}
async function loadAuthUsers(){
  const tbody=document.getElementById('accountUsersTable');if(tbody)tbody.innerHTML='<tr><td colspan="6" style="padding:14px;text-align:center;">Memuat akun...</td></tr>';
  try{const result=await callServer('listAuthUsers',{});const users=Array.isArray(result.users)?result.users:[];if(!tbody)return;
    if(!users.length){tbody.innerHTML='<tr><td colspan="6" style="padding:14px;text-align:center;">Belum ada akun yang terdaftar.</td></tr>';return;}
    tbody.innerHTML=users.map(u=>{const self=String(u.username||'').toLowerCase()===String(currentUser?.username||'').toLowerCase();const status=u.enabled?'<span style="color:#047857;font-weight:700;">Aktif</span>':'<span style="color:#b91c1c;font-weight:700;">Nonaktif</span>';return `<tr style="border-top:1px solid var(--border);"><td style="padding:10px;"><strong>${escapeHtml(u.username)}</strong><br><span style="color:var(--text-secondary);">${escapeHtml(u.displayName||'')}</span></td><td style="padding:10px;">${escapeHtml(accountRoleLabel(u.role))}</td><td style="padding:10px;max-width:300px;white-space:normal;">${escapeHtml(accountScopeLabel(u))}</td><td style="padding:10px;">${status}</td><td style="padding:10px;white-space:nowrap;">${escapeHtml(accountDate(u.lastLoginAt))}</td><td style="padding:10px;white-space:nowrap;"><button type="button" class="account-reset-btn" data-username="${escapeHtml(u.username)}" style="padding:7px 9px;margin:2px;">Reset sandi</button>${self?'':`<button type="button" class="account-toggle-btn" data-username="${escapeHtml(u.username)}" data-enabled="${u.enabled?'false':'true'}" style="padding:7px 9px;margin:2px;">${u.enabled?'Nonaktifkan':'Aktifkan'}</button>`}</td></tr>`;}).join('');
    tbody.querySelectorAll('.account-reset-btn').forEach(button=>button.addEventListener('click',()=>openAccountPasswordReset(button.dataset.username)));
    tbody.querySelectorAll('.account-toggle-btn').forEach(button=>button.addEventListener('click',async()=>{const username=button.dataset.username;const enabled=button.dataset.enabled==='true';if(!confirm(`${enabled?'Aktifkan':'Nonaktifkan'} akun ${username}?${enabled?'':' Sesi aktif akun akan dicabut.'}`))return;button.disabled=true;try{const r=await callServer('setAuthUserEnabled',{username,enabled});setAccountStatus(r.message||'Status akun diperbarui.','success');await loadAuthUsers();}catch(e){alert('Gagal mengubah status akun: '+e.message);}finally{button.disabled=false;}}));
  }catch(err){if(tbody)tbody.innerHTML=`<tr><td colspan="6" style="padding:14px;color:#b91c1c;">Gagal memuat daftar akun: ${escapeHtml(err.message||String(err))}</td></tr>`;}
}
document.getElementById('btnAccountManagementNav')?.addEventListener('click',async()=>{if(currentUser?.role!=='admin'){alert('Hanya Super Admin yang dapat mengelola akun.');return;}populateAccountOpdOptions();updateAccountRoleFields();document.getElementById('accountManagementModal')?.classList.add('active');setAccountStatus('');await loadAuthUsers();});
document.getElementById('accountManagementClose')?.addEventListener('click',()=>document.getElementById('accountManagementModal')?.classList.remove('active'));
document.getElementById('accountReloadBtn')?.addEventListener('click',loadAuthUsers);
let accountResetTargetUsername='';
function openAccountPasswordReset(username){accountResetTargetUsername=String(username||'');document.getElementById('accountResetPasswordTarget').textContent=`Akun: ${accountResetTargetUsername}`;document.getElementById('accountResetPassword1').value='';document.getElementById('accountResetPassword2').value='';document.getElementById('accountResetPasswordStatus').textContent='';document.getElementById('accountResetPasswordStatus').style.color='var(--text-secondary)';document.getElementById('accountResetPasswordModal').classList.add('active');resetPasswordVisibility();setTimeout(()=>document.getElementById('accountResetPassword1')?.focus(),50);}
function closeAccountPasswordReset(){document.getElementById('accountResetPasswordModal')?.classList.remove('active');accountResetTargetUsername='';document.getElementById('accountResetPassword1').value='';document.getElementById('accountResetPassword2').value='';resetPasswordVisibility();}
document.getElementById('accountResetPasswordCancel')?.addEventListener('click',closeAccountPasswordReset);

// Aksesibilitas: kontrol hide/unhide reset sandi menggunakan ikon SVG (bukan emoji).
const resetEyeSvgOpen = '<svg class="password-visibility-svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const resetEyeSvgClosed = '<svg class="password-visibility-svg" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.2 10.2 0 0 1 12 5c6.2 0 10 7 10 7a15 15 0 0 1-3.2 3.9M6.4 6.4C3.6 8.2 2 12 2 12s3.8 7 10 7c1.6 0 3.1-.5 4.3-1.2"/><path d="M10 10a3 3 0 0 0 4 4"/></svg>';
function resetPasswordVisibility(){
  document.querySelectorAll('[data-toggle-reset-password]').forEach(button=>{
    const input=document.getElementById(button.dataset.toggleResetPassword);if(!input)return;
    input.type='password';button.setAttribute('aria-pressed','false');button.setAttribute('aria-label','Tampilkan password');button.title='Tampilkan password';button.innerHTML=resetEyeSvgOpen;
  });
}
document.querySelectorAll('[data-toggle-reset-password]').forEach(button=>button.addEventListener('click',()=>{
  const input=document.getElementById(button.dataset.toggleResetPassword);if(!input)return;
  const isVisible=input.type==='text';input.type=isVisible?'password':'text';
  button.setAttribute('aria-pressed',String(!isVisible));button.setAttribute('aria-label',isVisible?'Tampilkan password':'Sembunyikan password');button.title=isVisible?'Tampilkan password':'Sembunyikan password';button.innerHTML=isVisible?resetEyeSvgOpen:resetEyeSvgClosed;
  input.focus({preventScroll:true});
}));

document.getElementById('accountResetPasswordForm')?.addEventListener('submit',async event=>{event.preventDefault();if(currentUser?.role!=='admin'||!accountResetTargetUsername){document.getElementById('accountResetPasswordStatus').textContent='Akses tidak diizinkan.';return;}const password=document.getElementById('accountResetPassword1').value;const confirmPassword=document.getElementById('accountResetPassword2').value;const status=document.getElementById('accountResetPasswordStatus');if(password.length<16){status.textContent='Password minimal 16 karakter.';status.style.color='#b91c1c';return;}if(password!==confirmPassword){status.textContent='Konfirmasi password tidak sama.';status.style.color='#b91c1c';return;}const button=document.getElementById('accountResetPasswordSubmit');button.disabled=true;button.textContent='Menyimpan…';status.textContent='Memproses reset password…';try{const result=await callServer('resetAuthUserPassword',{username:accountResetTargetUsername,password});status.textContent=result.message||'Password berhasil direset.';status.style.color='#047857';await loadAuthUsers();setTimeout(closeAccountPasswordReset,700);}catch(err){status.textContent=err.message||'Reset password gagal.';status.style.color='#b91c1c';}finally{button.disabled=false;button.textContent='Simpan Password';}});
accountRoleField?.addEventListener('change',updateAccountRoleFields);
document.getElementById('accountUserForm')?.addEventListener('submit',async event=>{event.preventDefault();if(currentUser?.role!=='admin'){setAccountStatus('Akses hanya untuk Super Admin.','error');return;}const username=document.getElementById('accountUsername').value.trim();const displayName=document.getElementById('accountDisplayName').value.trim();const role=String(accountRoleField?.value||'opd');const password=document.getElementById('accountPassword').value;const opdName=document.getElementById('accountOpdName').value;
  if(password.length<16){setAccountStatus('Password minimal 16 karakter.','error');return;}if(role==='opd'&&!opdName){setAccountStatus('Pilih OPD untuk akun Operator.','error');return;}const button=document.getElementById('accountCreateBtn');button.disabled=true;button.textContent='Menyimpan…';setAccountStatus('Membuat akun…');
  try{const r=await callServer('createAuthUser',{username,displayName,role,password,opdName,year:String(currentYear)});setAccountStatus(r.message||'Akun berhasil dibuat.','success');document.getElementById('accountUsername').value='';document.getElementById('accountDisplayName').value='';document.getElementById('accountPassword').value='';document.getElementById('accountOpdName').value='';await loadAuthUsers();}catch(err){setAccountStatus(err.message||'Gagal membuat akun.','error');}finally{button.disabled=false;setUiLabel(button,'plus','Buat Akun');}
});
updateAccountRoleFields();

// ====== MODAL HAPUS OPD ======
let deleteTargetId = null;
function openConfirmModal(id) {
  deleteTargetId = id;
  let message = '';
  if (id === 'all') {
    message = 'Yakin ingin menghapus SEMUA data OPD?';
  } else {
    const row = rows.find(r => r.id === id);
    const opdName = row ? row.opd : 'OPD ini';
    message = `Yakin ingin menghapus OPD "${opdName}"?`;
  }
  document.getElementById('confirmMessage').textContent = message;
  document.getElementById('confirmPassword').value = '';
  document.getElementById('confirmError').style.display = 'none';
  document.getElementById('confirmModal').classList.add('active');
}
function closeConfirmModal() {
  document.getElementById('confirmModal').classList.remove('active');
  document.getElementById('confirmPassword').value = '';
  document.getElementById('confirmError').style.display = 'none';
}
document.getElementById('togglePassword').addEventListener('click', function() {
  const input = document.getElementById('confirmPassword');
  if (input.type === 'password') {
    input.type = 'text';
    this.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  } else {
    input.type = 'password';
    this.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  }
});
document.getElementById('confirmOk').addEventListener('click', async function() {
  const password = document.getElementById('confirmPassword').value.trim();
  const errorDiv = document.getElementById('confirmError');
  const btnOk = this;

  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Menghapus...');

  try {
    const valid = await verifyDelete(password);
    if (!valid) {
      setUiLabel(errorDiv,'close','Password hapus salah!');
      errorDiv.style.display = 'block';
      errorDiv.style.background = '#fee2e2';
      errorDiv.style.color = '#dc2626';
      return;
    }

    const result = await callServer('deleteOpd', { opdId: deleteTargetId, year: currentYear });
    if (result.status === 'error') {
      errorDiv.textContent = ' ' + result.message;
      errorDiv.style.display = 'block';
      errorDiv.style.background = '#fee2e2';
      errorDiv.style.color = '#dc2626';
      return;
    }

    await loadData();
    closeConfirmModal();
  } catch (err) {
    errorDiv.textContent = 'Terjadi kesalahan: ' + err.message;
    errorDiv.style.display = 'block';
    errorDiv.style.background = '#fee2e2';
    errorDiv.style.color = '#dc2626';
  } finally {
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Hapus';
  }
});

// ====== MODAL EDIT SUBUNSUR ======
// Pengurutan kode SPIP bertingkat harus berdasarkan setiap segmen angka.
// Contoh: 3.2 < 3.10 < 3.11 (bukan berdasarkan nilai desimal).
function compareSpipCode(a, b) {
  const pa = String(a ?? '').split('.').map(v => Number(v));
  const pb = String(b ?? '').split('.').map(v => Number(v));
  const len = Math.max(pa.length, pb.length);

  for (let i = 0; i < len; i++) {
    const va = Number.isFinite(pa[i]) ? pa[i] : 0;
    const vb = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

let editingRowId = null;
let editingSubunsurSnapshot = null;
let fileToDelete = null;
let modalAutosaveTimer = null;
let modalAutosaveRunning = false;
async function fetchAuthoritativeRow(opdId){
  try{
    const year=currentYear,epoch=authEpoch;
    const data=await callServer('getData',{year,format:'dashboard-v2',changedOpds:JSON.stringify([String(opdId)])});
    if(epoch!==authEpoch||year!==currentYear||!Array.isArray(data)) return null;
    const fresh=data.find(r=>String(r.id)===String(opdId));
    if(!fresh) return null;
    const idx=rows.findIndex(r=>String(r.id)===String(opdId));
    if(idx>=0)return Object.assign(rows[idx],normalizeDashboardRow(fresh));
    return normalizeDashboardRow(fresh);
  }catch(err){
    console.warn('Gagal memuat data OPD terbaru:',err);
    return null;
  }
}


// ====== NAVIGASI EVIDENCE STRUKTUR & PROSES ======
// 25 sub-unsur dibagi menjadi 5 unsur SPIP agar pengguna tidak perlu melihat
// seluruh parameter/evidence dalam satu halaman. Struktur data lama tetap dipakai.
const SPIP_UNSUR_INFO = {
  '1': { code:'1', icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-compass"/></svg>', title:'Lingkungan Pengendalian', subtitle:'Membangun lingkungan pengendalian yang sehat dan berintegritas' },
  '2': { code:'2', icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-alert"/></svg>', title:'Penilaian Risiko', subtitle:'Mengidentifikasi dan menganalisis risiko pencapaian tujuan' },
  '3': { code:'3', icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-tools"/></svg>', title:'Kegiatan Pengendalian', subtitle:'Menjalankan pengendalian atas proses dan transaksi penting' },
  '4': { code:'4', icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-message"/></svg>', title:'Informasi dan Komunikasi', subtitle:'Menjamin informasi relevan dan komunikasi yang efektif' },
  '5': { code:'5', icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-search"/></svg>', title:'Pemantauan', subtitle:'Memantau efektivitas pengendalian secara berkelanjutan' }
};

function parseEvidenceFilesForNavigation(rawFiles) {
  if (Array.isArray(rawFiles)) return rawFiles;
  if (typeof rawFiles === 'string') {
    try {
      const parsed = JSON.parse(rawFiles);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  if (rawFiles && typeof rawFiles === 'object') {
    if (Array.isArray(rawFiles.files)) return rawFiles.files;
    return Object.values(rawFiles).filter(v => typeof v === 'string' || (v && typeof v === 'object'));
  }
  return [];
}

function getSubunsurNavigationSummary(row, subCode) {
  const subInfo = SUBUNSUR_DATA[subCode];
  const files = [];
  let parameters = 0;
  (subInfo?.params || []).forEach(param => {
    parameters++;
    for (let lv = 1; lv <= 5; lv++) {
      files.push(...parseEvidenceFilesForNavigation(row?.subunsurs?.[subCode]?.[param.id]?.['files' + lv]));
    }
  });
  const verification = getFileVerificationSummary(files);
  return { parameters, totalFiles: verification.total, verifiedFiles: verification.verified, percentage: verification.percentage || 0 };
}

function getUnsurNavigationSummary(row, unsurCode) {
  const subCodes = Object.keys(SUBUNSUR_DATA || {}).filter(code => String(code).split('.')[0] === String(unsurCode)).sort(compareSpipCode);
  let parameters = 0, totalFiles = 0, verifiedFiles = 0;
  subCodes.forEach(subCode => {
    const summary = getSubunsurNavigationSummary(row, subCode);
    parameters += summary.parameters;
    totalFiles += summary.totalFiles;
    verifiedFiles += summary.verifiedFiles;
  });
  return {
    subunsurs: subCodes.length,
    parameters,
    totalFiles,
    verifiedFiles,
    percentage: totalFiles ? Math.round((verifiedFiles / totalFiles) * 10000) / 100 : 0
  };
}

function getUnsurNavigationData() {
  return Object.keys(SPIP_UNSUR_INFO).map(code => ({
    ...SPIP_UNSUR_INFO[code],
    subCodes: Object.keys(SUBUNSUR_DATA || {}).filter(subCode => String(subCode).split('.')[0] === code).sort(compareSpipCode)
  }));
}

async function openEditModal(id) {
  let row = rows.find(r => r.id === id);
  if (!row) return;
  const freshRow = await fetchAuthoritativeRow(id);
  if (freshRow) row = freshRow;
  if (!row.subunsurs) row.subunsurs = {};
  Object.keys(SUBUNSUR_DATA).forEach(subCode => {
    if (!row.subunsurs[subCode]) row.subunsurs[subCode] = {};
    SUBUNSUR_DATA[subCode].params.forEach(param => {
      if (!row.subunsurs[subCode][param.id]) row.subunsurs[subCode][param.id] = { level: 0 };
    });
  });
  editingRowId = row.id;
  // Snapshot dipakai untuk mengirim hanya field yang benar-benar berubah.
  editingSubunsurSnapshot = JSON.parse(JSON.stringify(row.subunsurs));
  document.getElementById('modalOpdName').textContent = row.opd || 'Tanpa Nama';
  const container = document.getElementById('subunsurContainer');
  container.innerHTML = '';

  const sortedSubs = Object.keys(SUBUNSUR_DATA).sort(compareSpipCode);

  sortedSubs.forEach(subCode => {
    const subInfo = SUBUNSUR_DATA[subCode];
    const subDiv = document.createElement('div');
    subDiv.className = 'sub-item evidence-sub-panel';
    subDiv.dataset.element = String(subCode).split('.')[0];
    subDiv.dataset.subCode = String(subCode);
    subDiv.innerHTML = `<label>${subInfo.label}</label>`;
    
    const sortedParams = [...subInfo.params].sort((a,b) => compareSpipCode(a.id, b.id));
    
    sortedParams.forEach(param => {
      const rawData = (row.subunsurs[subCode] && row.subunsurs[subCode][param.id]) || { level: 0 };
      const data = { ...rawData, level: Math.max(0, Math.min(5, Number(rawData.level) || 0)) };
      const paramDiv = document.createElement('div');
      paramDiv.style.borderTop = '1px solid var(--border)';
      paramDiv.style.paddingTop = '10px';
      paramDiv.style.marginTop = '10px';
      const paramsHtml = `<div class="parameter-context" aria-label="Identitas sub-unsur dan parameter">
  <div class="parameter-subunsur-title"><span class="parameter-context-label">Sub-Unsur</span><strong>${subInfo.label}</strong></div>
  <div class="params-box"><p><strong style="font-size:14px;">Parameter:</strong> <span class="param-desc-text">${param.desc}</span></p></div>
</div>`;
      const levelSelect = `<div class="level-select"><span style="font-size:12px;color:var(--text-secondary)">Level:</span><select data-sub="${subCode}" data-param="${param.id}" data-field="level"><option value="0" ${data.level === 0 ? 'selected' : ''}>0</option>${[1,2,3,4,5].map(lv => `<option value="${lv}" ${data.level === lv ? 'selected' : ''}>${lv}</option>`).join('')}</select></div>`;
      let evidHtml = `<div class="evid-group">`;
      for (let lv = 1; lv <= 5; lv++) {
        const evid = data['evid' + lv] || '';
        const levelInfo = (param.levels && param.levels[lv - 1]) ? param.levels[lv - 1] : { grade: '?', desc: 'Tidak ada kriteria', evidence: 'Tidak ada evidence', note: 'Tidak ada catatan' };
        evidHtml += `<div class="evid-row" data-sub="${subCode}" data-param="${param.id}" data-level="${lv}">
  <label>Level ${lv} (${levelInfo.grade})</label>
  <div class="guide-box"><strong><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-book"/></svg> Kriteria:</strong><p>${levelInfo.desc}</p><strong><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clip"/></svg> Evidence yang Disarankan:</strong><p>${levelInfo.evidence}</p><strong><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-note"/></svg> Tahapan Grade:</strong><p>${levelInfo.note}</p></div>
  <textarea data-sub="${subCode}" data-param="${param.id}" data-field="evid${lv}" placeholder="Uraian evidence...">${evid}</textarea>
  <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
    ${evidencePeriodControl()}<input type="file" multiple data-sub="${subCode}" data-param="${param.id}" data-level="${lv}" accept=".pdf,.doc,.docx,.jpg,.png,.mp4,.webm,.mov,.avi,.mkv,.xlsx,.pptx">
    <small style="color:#64748b;">Maks. 10 MB/file • total pilihan maks. 10 MB • bisa pilih banyak file dengan Ctrl/Shift</small>
  </div>
  <div class="evid-upload-progress" data-sub="${subCode}" data-param="${param.id}" data-level="${lv}"></div>
  <div class="verification-level-summary" data-sub="${subCode}" data-param="${param.id}" data-level="${lv}"></div>
  <div class="file-list" style="margin-top:8px; display:flex; flex-direction:column; gap:6px;"></div>
</div>`;
      }
      evidHtml += `</div>`;
      paramDiv.innerHTML = paramsHtml + levelSelect + evidHtml;
      subDiv.appendChild(paramDiv);
    });
    container.appendChild(subDiv);
  });

  // Pisahkan tampilan menjadi: 5 Unsur -> daftar Sub-Unsur -> detail parameter/evidence.
  // Semua input lama tetap berada di DOM supaya fitur simpan, draft, autosave, upload,
  // dan verifikasi tetap memakai selector/data-* yang sama.
  const allSubPanels = Array.from(container.querySelectorAll('.evidence-sub-panel'));
  const navRoot = document.createElement('div');
  navRoot.className = 'evidence-structure-nav';

  const navHeader = document.createElement('div');
  navHeader.className = 'evidence-nav-header';
  navHeader.innerHTML = `
    <div class="evidence-nav-title-row">
      <div>
        <div class="evidence-nav-kicker"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-folder"/></svg> EVIDENCE STRUKTUR & PROSES</div>
        <h4 class="evidence-nav-title">Pilih Unsur yang ingin dikerjakan</h4>
        <p class="evidence-nav-description">Tampilan dipisah bertahap agar tidak penuh: pilih 1 Unsur → pilih Sub-Unsur → kelola parameter, uraian, upload, dan verifikasi evidence.</p>
      </div>
      <div class="evidence-nav-total-badge"><strong>${Object.keys(SUBUNSUR_DATA || {}).length}</strong><span>Sub-Unsur</span></div>
    </div>
    <div class="evidence-breadcrumb" aria-label="Navigasi Evidence Struktur dan Proses">
      <button type="button" class="evidence-crumb is-active" data-nav-target="unsur">5 Unsur</button>
      <span>›</span>
      <button type="button" class="evidence-crumb" data-nav-target="sub" disabled>Sub-Unsur</button>
      <span>›</span>
      <button type="button" class="evidence-crumb" data-nav-target="detail" disabled>Detail Evidence</button>
    </div>
  `;
  navRoot.appendChild(navHeader);

  const unsurScreen = document.createElement('div');
  unsurScreen.className = 'evidence-nav-screen';
  unsurScreen.dataset.screen = 'unsur';

  const unsurGrid = document.createElement('div');
  unsurGrid.className = 'evidence-unsur-grid';

  const unsurData = getUnsurNavigationData();
  unsurData.forEach(info => {
    const summary = getUnsurNavigationSummary(row, info.code);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'evidence-unsur-card';
    card.dataset.unsur = info.code;
    card.innerHTML = `
      <span class="evidence-unsur-icon">${info.icon}</span>
      <span class="evidence-unsur-code">UNSUR ${info.code}</span>
      <span class="evidence-unsur-title">${escapeHtml(info.title)}</span>
      <span class="evidence-unsur-subtitle">${escapeHtml(info.subtitle)}</span>
      <span class="evidence-unsur-meta">
        <span>${summary.subunsurs} Sub-Unsur</span>
        <span>${summary.parameters} Parameter</span>
      </span>
      <span class="evidence-unsur-progress">
        <span class="evidence-unsur-progress-bar"><i style="width:${Math.max(0, Math.min(100, summary.percentage))}%"></i></span>
        <strong>${summary.totalFiles ? summary.percentage.toFixed(0) + '% terverifikasi' : 'Belum ada file'}</strong>
      </span>
      <span class="evidence-unsur-action">Buka Unsur <span>→</span></span>
    `;
    unsurGrid.appendChild(card);
  });
  unsurScreen.appendChild(unsurGrid);

  const subScreen = document.createElement('div');
  subScreen.className = 'evidence-nav-screen hidden';
  subScreen.dataset.screen = 'sub';

  const subScreenHead = document.createElement('div');
  subScreenHead.className = 'evidence-sub-screen-head';
  subScreenHead.innerHTML = `
    <button type="button" class="evidence-back-btn" data-back="unsur">← Kembali ke 5 Unsur</button>
    <div>
      <div class="evidence-nav-kicker" id="evidenceSelectedUnsurKicker">UNSUR</div>
      <h4 class="evidence-nav-title" id="evidenceSelectedUnsurTitle">Sub-Unsur</h4>
      <p class="evidence-nav-description" id="evidenceSelectedUnsurDescription">Pilih Sub-Unsur.</p>
    </div>
  `;
  subScreen.appendChild(subScreenHead);

  const subGrid = document.createElement('div');
  subGrid.className = 'evidence-subunsur-grid';
  unsurData.forEach(info => {
    info.subCodes.forEach(subCode => {
      const summary = getSubunsurNavigationSummary(row, subCode);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'evidence-subunsur-card';
      card.dataset.element = info.code;
      card.dataset.sub = subCode;
      const label = SUBUNSUR_DATA[subCode]?.label || subCode;
      card.innerHTML = `
        <span class="evidence-subunsur-code">${escapeHtml(subCode)}</span>
        <span class="evidence-subunsur-title">${escapeHtml(label.slice(String(subCode).length).trim())}</span>
        <span class="evidence-subunsur-meta">
          <span>${summary.parameters} Parameter</span>
          <span>${summary.totalFiles} File</span>
        </span>
        <span class="evidence-subunsur-progress">
          <strong>${summary.totalFiles ? summary.percentage.toFixed(0) + '%' : '0%'} verifikasi</strong>
          <span class="evidence-subunsur-progressbar"><i style="width:${Math.max(0, Math.min(100, summary.percentage))}%"></i></span>
        </span>
        <span class="evidence-unsur-action">Buka Sub-Unsur <span>→</span></span>
      `;
      subGrid.appendChild(card);
    });
  });
  subScreen.appendChild(subGrid);

  const detailScreen = document.createElement('div');
  detailScreen.className = 'evidence-nav-screen hidden';
  detailScreen.dataset.screen = 'detail';

  const detailHead = document.createElement('div');
  detailHead.className = 'evidence-detail-head';
  detailHead.innerHTML = `
    <button type="button" class="evidence-back-btn" data-back="sub">← Kembali ke Sub-Unsur</button>
    <div>
      <div class="evidence-nav-kicker" id="evidenceSelectedSubKicker">SUB-UNSUR</div>
      <h4 class="evidence-nav-title" id="evidenceSelectedSubTitle">Detail Evidence</h4>
      <p class="evidence-nav-description">Kelola level, uraian evidence, upload file, serta verifikasi dokumen untuk Sub-Unsur ini.</p>
    </div>
  `;
  detailScreen.appendChild(detailHead);

  const detailBody = document.createElement('div');
  detailBody.className = 'evidence-detail-body';
  allSubPanels.forEach(panel => {
    panel.hidden = true;
    detailBody.appendChild(panel);
  });
  detailScreen.appendChild(detailBody);

  navRoot.appendChild(unsurScreen);
  navRoot.appendChild(subScreen);
  navRoot.appendChild(detailScreen);
  container.innerHTML = '';
  container.appendChild(navRoot);

  const breadcrumbButtons = Array.from(navRoot.querySelectorAll('.evidence-crumb'));
  const screens = {
    unsur: unsurScreen,
    sub: subScreen,
    detail: detailScreen
  };

  function setScreen(name) {
    Object.entries(screens).forEach(([key, screen]) => screen.classList.toggle('hidden', key !== name));
    breadcrumbButtons.forEach(btn => {
      const target = btn.dataset.navTarget;
      btn.classList.toggle('is-active', target === name);
    });
  }

  function selectUnsur(unsurCode) {
    const info = SPIP_UNSUR_INFO[unsurCode];
    if (!info) return;
    subScreen.querySelector('#evidenceSelectedUnsurKicker').textContent = `UNSUR ${info.code}`;
    subScreen.querySelector('#evidenceSelectedUnsurTitle').textContent = info.title;
    subScreen.querySelector('#evidenceSelectedUnsurDescription').textContent = info.subtitle;
    subGrid.querySelectorAll('.evidence-subunsur-card').forEach(card => {
      card.classList.toggle('hidden', card.dataset.element !== String(unsurCode));
    });
    breadcrumbButtons.forEach(btn => {
      if (btn.dataset.navTarget === 'sub') btn.disabled = false;
      if (btn.dataset.navTarget === 'detail') btn.disabled = true;
    });
    setScreen('sub');
    subScreen.scrollIntoView({ block:'start', behavior:'smooth' });
  }

  function selectSubunsur(subCode) {
    const info = SUBUNSUR_DATA[subCode];
    if (!info) return;
    detailScreen.querySelector('#evidenceSelectedSubKicker').textContent = `SUB-UNSUR ${subCode}`;
    detailScreen.querySelector('#evidenceSelectedSubTitle').textContent = info.label;
    allSubPanels.forEach(panel => { panel.hidden = panel.dataset.subCode !== String(subCode); });
    const subElementCode = String(subCode).split('.')[0];
    breadcrumbButtons.forEach(btn => {
      if (btn.dataset.navTarget === 'sub') btn.disabled = false;
      if (btn.dataset.navTarget === 'detail') btn.disabled = false;
    });
    setScreen('detail');
    detailScreen.scrollIntoView({ block:'start', behavior:'smooth' });
  }

  navRoot.querySelectorAll('.evidence-unsur-card').forEach(card => {
    card.addEventListener('click', () => selectUnsur(card.dataset.unsur));
  });
  navRoot.querySelectorAll('.evidence-subunsur-card').forEach(card => {
    card.addEventListener('click', () => selectSubunsur(card.dataset.sub));
  });
  navRoot.querySelectorAll('[data-back="unsur"]').forEach(btn => btn.addEventListener('click', () => {
    breadcrumbButtons.forEach(crumb => {
      if (crumb.dataset.navTarget !== 'unsur') crumb.disabled = true;
    });
    setScreen('unsur');
    unsurScreen.scrollIntoView({ block:'start', behavior:'smooth' });
  }));
  navRoot.querySelectorAll('[data-back="sub"]').forEach(btn => btn.addEventListener('click', () => {
    breadcrumbButtons.forEach(crumb => {
      if (crumb.dataset.navTarget === 'detail') crumb.disabled = true;
      if (crumb.dataset.navTarget === 'sub') crumb.disabled = false;
    });
    setScreen('sub');
    subScreen.scrollIntoView({ block:'start', behavior:'smooth' });
  }));
  breadcrumbButtons.forEach(btn => btn.addEventListener('click', () => {
    if (btn.disabled) return;
    if (btn.dataset.navTarget === 'unsur') {
      breadcrumbButtons.forEach(crumb => { if (crumb.dataset.navTarget !== 'unsur') crumb.disabled = true; });
      setScreen('unsur');
    } else if (btn.dataset.navTarget === 'sub') {
      breadcrumbButtons.forEach(crumb => { if (crumb.dataset.navTarget === 'detail') crumb.disabled = true; });
      setScreen('sub');
    }
  }));

  setScreen('unsur');

  document.getElementById('editModal').classList.add('active');
  sortedSubs.forEach(subCode => {
    SUBUNSUR_DATA[subCode].params.forEach(param => {
      for (let lv = 1; lv <= 5; lv++) renderFileList(row, subCode, param.id, lv);
    });
  });

  restoreModalDraft();
  const syncLiveStructureValue = (el) => {
    if (!el || el.dataset.field !== 'level' || !editingRowId) return;
    const liveRow = rows.find(r => String(r.id) === String(editingRowId));
    if (!liveRow) return;
    liveRow.subunsurs = liveRow.subunsurs || {};
    liveRow.subunsurs[el.dataset.sub] = liveRow.subunsurs[el.dataset.sub] || {};
    liveRow.subunsurs[el.dataset.sub][el.dataset.param] = liveRow.subunsurs[el.dataset.sub][el.dataset.param] || {level:0};
    liveRow.subunsurs[el.dataset.sub][el.dataset.param].level = Math.max(0, Math.min(5, Number(el.value) || 0));
    liveRow.parameterLevels = liveRow.parameterLevels || {};
    liveRow.parameterLevels[`${el.dataset.sub}|${el.dataset.param}`] = liveRow.subunsurs[el.dataset.sub][el.dataset.param].level;
    const bd = getRowStructureProcessBreakdown(liveRow);
    // Selecting a level is an assessment input, not a verified score.
    liveRow.nilaiStrukturProses = bd.value;
    liveRow.sa = bd.value;
    liveRow.strukturProsesStatus = bd.verifiedParams>=bd.totalParams&&bd.totalParams>0?'Selesai':(bd.verifiedParams>0?'Proses':'Belum');
    const tableInput = document.querySelector(`.auto-structure-value[data-id=\"${CSS.escape(String(liveRow.id))}\"]`);
    if (tableInput) tableInput.value = bd.value.toFixed(2);
    updateKpisLocal();
  };
  container.addEventListener('input', (e) => { syncLiveStructureValue(e.target); scheduleModalDraftSave(); });
  container.addEventListener('change', (e) => { syncLiveStructureValue(e.target); scheduleModalDraftSave(); });
  container.addEventListener('input', scheduleModalServerAutosave);
  container.addEventListener('change', scheduleModalServerAutosave);

  container.querySelectorAll('input[type="file"]').forEach(input => {
    input.onchange = async (e) => {
      const fileInput = e.target;
      const subCode = fileInput.dataset.sub;
      const paramId = fileInput.dataset.param;
      const level = fileInput.dataset.level;
      const targetRow = rows.find(r => r.id === editingRowId);
      if (!targetRow) return;
      const fileList = Array.from(fileInput.files);
      if (fileList.length === 0) return;
      try {
        validateSelectedUploadFiles(fileList, 'file');
      } catch (err) {
        showWarning(' ' + err.message);
        fileInput.value = '';
        return;
      }

      const progressContainer = document.querySelector(`.evid-upload-progress[data-sub="${subCode}"][data-param="${paramId}"][data-level="${level}"]`);
      if (!progressContainer) {
        showWarning('Area progress upload tidak ditemukan. Silakan buka ulang detail subunsur.');
        fileInput.value = '';
        return;
      }
      progressContainer.classList.add('active');
      progressContainer.innerHTML = '';

      let completed = 0;
      for (const file of fileList) {
        const progressItem = document.createElement('div');
        progressItem.className = 'progress-item';
        progressItem.innerHTML = `
          <div class="progress-label">${file.name}</div>
          <div class="progress-bar"><div class="progress-bar-fill" style="width:0%"></div></div>
          <div class="progress-text">0%</div>
        `;
        progressContainer.appendChild(progressItem);
        const fill = progressItem.querySelector('.progress-bar-fill');
        const text = progressItem.querySelector('.progress-text');

        fill.style.width = '15%';
        text.textContent = 'Mengirim…';
        const sessionUploadId=crypto.randomUUID();
        const pendingRecord={type:'evidence',validThroughYear:input.parentElement.querySelector('[data-valid-through]')?.value||currentYear,uploadId:sessionUploadId,opdId:targetRow.id,opdName:targetRow.opd||'OPD',subCode,paramId,level:String(level),year:currentYear,file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};
        pendingUploadFiles.set(sessionUploadId,file);
        try {
          await persistUploadBeforeSend(pendingRecord);
          const result = await uploadFile(targetRow, subCode, paramId, level, file, sessionUploadId,pendingRecord.validThroughYear);
          if (result.r2Saved && result.r2Key) { pendingUploadFiles.delete(sessionUploadId); await deletePendingUploadFromIndexedDB(sessionUploadId); }
          else { pendingRecord.r2Key=null;pendingRecord.url=result.url||'';pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord); }
          fill.style.width = '100%';
          text.textContent = result.syncStatus === 'done' ? '100% • R2 + Drive terverifikasi' : '100% • R2 tersimpan · Drive otomatis';
           const fileArray=ensureEvidenceFileArray(targetRow.subunsurs=targetRow.subunsurs||{},subCode,paramId,level);
           const uploadItem={
             url: result.url,
             r2Saved: !!result.r2Saved,
             fileName: result.fileName || file.name,
             gdriveId: result.gdriveId || null,
             syncStatus: result.syncStatus || 'pending',
             syncError: result.driveError || null,
             r2Key: result.r2Key || null,
             fileType: file.type || 'application/octet-stream',
             uploadId: result.uploadId || sessionUploadId,
             uploadedAt: new Date().toISOString()
           };
           const existingUpload=fileArray.find(x=>x && typeof x==='object' && x.uploadId===uploadItem.uploadId);
           if(existingUpload) Object.assign(existingUpload,uploadItem); else fileArray.push(uploadItem);
          renderFileList(targetRow, subCode, paramId, level);
          completed++;
          setTimeout(() => {
            progressItem.remove();
            if (progressContainer.children.length === 0) progressContainer.classList.remove('active');
          }, 1000);
        } catch (err) {
          // Retry otomatis dengan uploadId yang sama hanya untuk permintaan yang belum
          // menerima konfirmasi R2. Pengiriman Google Drive tidak diulang dari browser.
          let recovered=false;
          for(let retry=1; retry<=2; retry++) {
            if(!err?.transient) break;
            text.textContent=`Retry ${retry}/2…`;
            try {
              await new Promise(r=>setTimeout(r,700*retry));
              const result=await uploadFile(targetRow,subCode,paramId,level,file,sessionUploadId,pendingRecord.validThroughYear);
               const fileArray=ensureEvidenceFileArray(targetRow.subunsurs=targetRow.subunsurs||{},subCode,paramId,level);
               const uploadItem={url:result.url,fileName:result.fileName||file.name,gdriveId:result.gdriveId||null,syncStatus:result.syncStatus||'pending',syncError:result.driveError||null,r2Key:result.r2Key||null,fileType:file.type||'application/octet-stream',uploadId:result.uploadId||sessionUploadId,uploadedAt:new Date().toISOString()};
               const existingUpload=fileArray.find(x=>x && typeof x==='object' && x.uploadId===uploadItem.uploadId);
               if(existingUpload) Object.assign(existingUpload,uploadItem); else fileArray.push(uploadItem);
              renderFileList(targetRow,subCode,paramId,level);
              fill.style.width='100%'; text.textContent=result.syncStatus==='done'?'100% • R2 + Drive terverifikasi':'100% • R2 tersimpan · Drive otomatis';
              if(result.r2Saved&&result.r2Key){pendingUploadFiles.delete(sessionUploadId);await deletePendingUploadFromIndexedDB(sessionUploadId);}else{pendingRecord.r2Key=null;pendingRecord.url=result.url||'';pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);pendingUploadFiles.set(sessionUploadId,file);} recovered=true; completed++; break;
            } catch(e) { err=e; }
          }
          if(!recovered){
            // Simpan file lokal hanya jika R2 belum mengonfirmasi penerimaan.
            // Setelah r2Saved=true, seluruh retry Drive berada di Worker server.
            pendingUploadFiles.set(sessionUploadId,file);
            pendingRecord.lastError=err?.message||String(err);pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);
             const list=ensureEvidenceFileArray(targetRow.subunsurs=targetRow.subunsurs||{},subCode,paramId,level);
             const pendingItem={url:'',fileName:file.name,gdriveId:null,syncStatus:'retrying',syncError:err.message,r2Key:null,fileType:file.type||'application/octet-stream',uploadId:sessionUploadId,localPending:true,uploadedAt:new Date().toISOString()};
             const existingPending=list.find(x=>x && typeof x==='object' && x.uploadId===sessionUploadId);
             if(existingPending) Object.assign(existingPending,pendingItem); else list.push(pendingItem);
            renderFileList(targetRow,subCode,paramId,level);
            fill.style.width='100%'; text.textContent='Menunggu koneksi · dicoba ulang otomatis';
            showWarning('File tetap diamankan di perangkat. Upload R2 akan dicoba ulang otomatis; Google Drive diproses otomatis setelah R2 terkonfirmasi.');
          }
        }

      }
      fileInput.value = '';
    };
  });
}

// ====== UPLOAD FILE ======
// Pertahankan aturan upload yang sudah ada: maksimal 10 MB per file dan
// maksimal total 10 MB per satu sesi pemilihan. File dalam satu sesi tetap diproses berurutan.
const MAX_FILE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_UPLOAD_BYTES = 10 * 1024 * 1024;

function validateSelectedUploadFiles(files, label='file') {
  const list = Array.from(files || []);
  if (!list.length) return;
  const tooBig = list.filter(f => (Number(f.size) || 0) > MAX_FILE_UPLOAD_BYTES);
  if (tooBig.length) {
    throw new Error(`${tooBig.length} ${label} melebihi 10 MB per file: ${tooBig[0].name}`);
  }
  const total = list.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  if (total > MAX_BATCH_UPLOAD_BYTES) {
    const totalMb = (total / 1024 / 1024).toFixed(2);
    throw new Error(`Total ${label} yang dipilih ${totalMb} MB. Maksimal total 10 MB per sekali pilih/upload; pecah menjadi beberapa sesi.`);
  }
}

async function uploadFile(row, subCode, paramId, level, file, existingUploadId=null,validThroughYear=currentYear) {
  if(!file)return;
  if(file.size>MAX_FILE_UPLOAD_BYTES)throw new Error('File terlalu besar! Maks 10 MB per file.');
  const uploadId=existingUploadId||crypto.randomUUID();
  const payload={__binaryFile:file,opdId:row.id,opdName:row.opd||'OPD',subunsur:subCode,paramId,level:String(level),year:currentYear,validThroughYear,fileName:file.name,fileType:file.type||'application/octet-stream',uploadId};
  const result=await callServerWithRetry('uploadFile',payload,3);
  return {url:result.url,fileName:result.fileName,gdriveId:result.googleDriveId||result.gdriveId||null,syncStatus:result.syncStatus||'pending',uploadId:result.uploadId||uploadId,r2Key:result.r2Key||null,r2Saved:!!result.r2Saved,driveError:result.driveError||null};
}

// Fungsi untuk membuat URL preview berdasarkan jenis file
function getPreviewUrl(fileUrl, fileName) {
  const ext = fileName.split('.').pop().toLowerCase();

  if (['pdf', 'doc', 'docx', 'ppt', 'pptx'].includes(ext)) {
    const encodedUrl = encodeURIComponent(fileUrl);
    return `https://docs.google.com/viewer?embedded=true&url=${encodedUrl}`;
  }

  if (['xls', 'xlsx'].includes(ext)) {
    const encodedUrl = encodeURIComponent(fileUrl);
    return `https://view.officeapps.live.com/op/view.aspx?src=${encodedUrl}`;
  }

  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
    return fileUrl;
  }

  return fileUrl;
}

function ensureEvidenceFileArray(container, subCode, paramId, level){
  container = container || {};
  container[subCode] = container[subCode] || {};
  container[subCode][paramId] = container[subCode][paramId] || {};
  const key = 'files' + level;
  const current = container[subCode][paramId][key];
  if (Array.isArray(current)) return current;
  if (typeof current === 'string') {
    try{
      const parsed = JSON.parse(current);
      if(Array.isArray(parsed)){
        container[subCode][paramId][key] = parsed;
        return parsed;
      }
    }catch(_){}
  }
  const arr = [];
  container[subCode][paramId][key] = arr;
  return arr;
}


async function replaceStructureEvidenceFile(row, subCode, paramId, level, uploadId, file, ui) {
  if (!row || !uploadId || !file) return;
  if (file.size > MAX_FILE_UPLOAD_BYTES) throw new Error('File terlalu besar! Maks 10 MB per file.');
  if (ui?.button) { ui.button.disabled = true; setUiLabel(ui.button,'clock','Mengganti...'); }
  try {
    const d = await callServerWithRetry('replaceEvidenceFile', {
      __binaryFile: file,
      opdId: row.id,
      subunsur: subCode,
      paramId,
      level: String(level),
      year: currentYear,
      uploadId,
      fileName: file.name,
      fileType: file.type || 'application/octet-stream'
    }, 3);
    const item = row.subunsurs?.[subCode]?.[paramId]?.['files' + level];
    const fileObj = Array.isArray(item) ? item.find(x => x && typeof x === 'object' && x.uploadId === uploadId) : null;
    if (fileObj && d.file) Object.assign(fileObj, d.file);
    renderFileList(row, subCode, paramId, level);
    const summary = getRowStructureVerificationSummary(row);
    row.structureVerificationSummary = summary;
    updateStructureVerificationTableSummary(row);
    render();
    showWarning('File sudah diganti di R2 dan Google Drive. File lama tidak dibuat sebagai file tambahan. Menunggu verifikasi Inspektorat.');
  } finally {
    if (ui?.button) { ui.button.disabled = false; setUiLabel(ui.button,'refresh','Ganti File'); }
  }
}

function attachStructureReplacementInput(div, row, subCode, paramId, level, uploadId) {
  const button = div.querySelector('.replace-evidence-btn');
  const input = div.querySelector('.replace-evidence-input');
  if (!button || !input) return;
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await replaceStructureEvidenceFile(row, subCode, paramId, level, uploadId, file, {button});
    } catch (err) {
      showWarning('Ganti file gagal: ' + (err.message || err));
    }
  });
}

function renderFileList(row, subCode, paramId, level) {
  const rowEl = document.querySelector(`.evid-row[data-sub="${subCode}"][data-param="${paramId}"][data-level="${level}"]`);
  if (!rowEl) return;
  const fileListEl = rowEl.querySelector('.file-list');
  if (!fileListEl) return;

  const rawFiles = (row.subunsurs?.[subCode]?.[paramId]?.['files' + level]);
  let files = [];
  if (Array.isArray(rawFiles)) {
    files = rawFiles;
  } else if (typeof rawFiles === 'string') {
    try { const parsed = JSON.parse(rawFiles); files = Array.isArray(parsed) ? parsed : []; } catch (_) { files = []; }
  } else if (rawFiles && typeof rawFiles === 'object') {
    if (Array.isArray(rawFiles.files)) files = rawFiles.files;
    else files = Object.values(rawFiles).filter(v => typeof v === 'string' || (v && typeof v === 'object'));
  }

  const summaryEl = rowEl.querySelector('.verification-level-summary');
  const summary = getFileVerificationSummary(files);
  if (summaryEl) {
    summaryEl.innerHTML = files.length
      ? `<strong>Persentase Verifikasi Level ${escapeHtml(level)}: ${summary.percentage.toFixed(0)}%</strong><span>Verifikasi selesai ${summary.progress.toFixed(0)}% · ${summary.total} file · Diterima ${summary.accepted} · Catatan ${summary.withNotes} · Dikembalikan ${summary.returned}</span>`
      : `<span>Belum ada file untuk diverifikasi pada Level ${escapeHtml(level)}.</span>`;
  }

  fileListEl.innerHTML = '';
  if (!files.length) {
    fileListEl.innerHTML = '<span style="font-size:12px;color:#64748b;">Belum ada file.</span>';
    return;
  }

  files.forEach((fileObj, index) => {
    let fileUrl = '', fileName = '';
    const isObject = fileObj && typeof fileObj === 'object';
    if (typeof fileObj === 'string') {
      fileUrl = fileObj;
      const urlParts = fileUrl.split('?')[0].split('/');
      fileName = decodeURIComponent(urlParts[urlParts.length - 1]) || `File ${index + 1}`;
    } else {
      fileUrl = fileObj?.url || '';
      fileName = fileObj?.fileName || fileObj?.name || `File ${index + 1}`;
    }

    const ext = fileName.split('.').pop().toLowerCase();
    const fileType = String(fileObj?.fileType || 'application/octet-stream');
    const previewAction = isObject && fileObj.uploadId
      ? `<button type="button" class="file-action evidence-preview-btn" data-opd-id="${escapeHtml(row.id)}" data-upload-id="${escapeHtml(fileObj.uploadId)}" data-file-name="${escapeHtml(fileName)}" data-file-type="${escapeHtml(fileType)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-eye"/></svg> Pratinjau</button>`
      : '';
    const fileTitle = isObject && fileObj.uploadId
      ? `<button type="button" class="file-name-preview" data-opd-id="${escapeHtml(row.id)}" data-upload-id="${escapeHtml(fileObj.uploadId)}" data-file-name="${escapeHtml(fileName)}" data-file-type="${escapeHtml(fileType)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clip"/></svg> ${escapeHtml(fileName)}</button>`
      : `<a href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer" class="file-link" title="Berkas lama tanpa ID upload; cara pembukaan ditentukan penyedia berkas"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clip"/></svg> Berkas lama: ${escapeHtml(fileName)}</a>`;

    const div = document.createElement('div');
    div.className = 'evidence-file-card';
    const status = isObject ? (fileObj.syncStatus || (fileObj.gdriveId ? 'done' : 'pending')) : 'pending';
    const statusLabel = status === 'done' ? '<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> R2 + Google Drive' : (status === 'retrying' ? '<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Google Drive diproses otomatis (tanpa klik ulang)' : '<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clock"/></svg> R2 diterima; Google Drive sedang diproses otomatis');
    const retryButton = isObject ? driveRetryButton(fileObj,{type:'evidence',opdId:row.id,subunsur:subCode,paramId,level}) : '';

    const verification = normalizeVerification(fileObj?.verification);
    const verifiedClass = verification.status ? ` is-${verification.status}` : '';
    const canVerify = isObject && !!fileObj.uploadId;
    const canReplace = canVerify && verification.status === 'dikembalikan';
    const replacementNotice = fileObj?.replacementStatus === 'menunggu_verifikasi'
      ? `<div class="file-replacement-notice"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> File sudah diganti${fileObj.replacedAt ? ' pada ' + escapeHtml(formatVerificationDate(fileObj.replacedAt)) : ''}. File lama tidak diduplikasi. Menunggu verifikasi Inspektorat.</div>`
      : '';
    const replaceHtml = canReplace ? `<button type="button" class="file-action replace-evidence-btn"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Ganti File</button><input type="file" class="replace-evidence-input" hidden accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.mp4,.webm,.mov,.avi,.mkv,.xlsx,.xls,.ppt,.pptx">` : '';
    const canLegacyVerify = ['admin','auditor','ppupd','irban'].includes(String(currentUser?.role||''));
    const workflowButton = canVerify ? `<button type="button" class="file-action evidence-workflow-btn" data-opd-id="${escapeHtml(row.id)}" data-upload-id="${escapeHtml(fileObj.uploadId)}" data-file-name="${escapeHtml(fileName)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Alur Verifikasi</button>` : '';
    const verifyHtml = (canVerify && canLegacyVerify) ? `
      <div class="file-verification-panel${verifiedClass}">
        <div class="file-verification-head"><strong><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Verifikasi Inspektorat</strong><span class="verification-score-badge">${getVerificationScore(fileObj)}%</span></div>
        ${replacementNotice}
        <div class="verification-form-grid">
          <label>Nama Pemeriksa<input type="text" maxlength="100" class="verify-examiner" value="${escapeHtml(verification.examinerName)}" placeholder="Ketik nama pemeriksa"></label>
          <label>Hasil Verifikasi<select class="verify-status">${verificationStatusOptions(verification.status)}</select></label>
        </div>
        <label class="verify-note-label">Catatan Pemeriksa<textarea maxlength="1000" class="verify-note" placeholder="Catatan, alasan pengembalian, atau koreksi yang perlu ditindaklanjuti...">${escapeHtml(verification.note)}</textarea></label>
        <div class="verification-save-row"><span class="verification-updated">${verification.verifiedAt ? 'Diverifikasi: ' + escapeHtml(formatVerificationDate(verification.verifiedAt)) : 'Belum diverifikasi'}</span><button type="button" class="verification-save-btn" data-verify-evidence="1"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-save"/></svg> Simpan Verifikasi</button>${replaceHtml}</div>
      </div>` : (canVerify ? `<div class="file-verification-legacy">Alur audit: Asesor PM OPD memeriksa → Auditor / PPUPD mengirim → BPKP memverifikasi akhir.${replacementNotice}${replaceHtml}</div>` : `
      <div class="file-verification-legacy"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-alert"/></svg> File lama belum memiliki identitas upload. Upload ulang file ini untuk mengaktifkan verifikasi per file.</div>`);

    div.innerHTML = `
      <div class="evidence-file-main">
        ${fileTitle}
        ${previewAction}
        ${workflowButton}
        <span class="evidence-storage-status">${statusLabel}</span>
        ${retryButton}
        <button type="button" class="file-action delete" onclick="removeUploadedFile('${row.id}', '${subCode}', '${paramId}', ${level}, '${String(fileUrl).replace(/'/g, "\\'")}', ${index})"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-trash"/></svg> Hapus</button>
      </div>
      ${verifyHtml}
    `;
    if (canVerify && canLegacyVerify) {
      const saveBtn = div.querySelector('.verification-save-btn');
      div.dataset.uploadId = fileObj.uploadId;
      saveBtn.dataset.uploadId = fileObj.uploadId;
      saveBtn.dataset.sub = subCode;
      saveBtn.dataset.param = paramId;
      saveBtn.dataset.level = String(level);
      saveBtn.addEventListener('click', async () => {
        const statusEl = div.querySelector('.verification-updated');
        try {
          setUiLabel(statusEl,'clock','Menyimpan verifikasi...');
          await saveEvidenceVerification(row, subCode, paramId, level, fileObj.uploadId, {
            name: div.querySelector('.verify-examiner'),
            note: div.querySelector('.verify-note'),
            status: div.querySelector('.verify-status'),
            button: saveBtn
          });
        } catch (err) {
          statusEl.textContent = ' ' + (err.message || err);
          statusEl.style.color = '#b91c1c';
        }
      });
    }
    if (canReplace) attachStructureReplacementInput(div, row, subCode, paramId, level, fileObj.uploadId);
    fileListEl.appendChild(div);
  });
}

// Retry always operates on the existing server-side upload ID; no new R2 object
// or browser duplicate is created. Backend validates each file's OPD and location.
function driveRetryButton(file,options={}){
  if(!file?.uploadId || (file.syncStatus==='done'&&file.gdriveId) || file.syncStatus==='deleted' || file.localPending)return '';
  const attr=(k,v)=>` data-${k}="${escapeHtml(String(v??''))}"`;
  return `<button type="button" class="drive-manual-retry-btn"${attr('retry-upload',file.uploadId)}${attr('retry-type',options.type||'evidence')}${attr('retry-opd',options.opdId||'')}${attr('retry-sub',options.subunsur||'')}${attr('retry-param',options.paramId||'')}${attr('retry-level',options.level||'')}${attr('retry-report',options.reportType||'')}${attr('retry-followup',options.followupId||'')}><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Retry Google Drive</button>`;
}
const driveRetryInFlight=new Set();
document.addEventListener('click',async event=>{
  const button=event.target.closest('.drive-manual-retry-btn');if(!button)return;
  event.preventDefault();
  const uploadId=button.dataset.retryUpload||'';if(!uploadId||driveRetryInFlight.has(uploadId))return;
  driveRetryInFlight.add(uploadId);button.disabled=true;
  const original=button.textContent;setUiLabel(button,'refresh','Mengirim Retry…');
  try{
    const payload={type:button.dataset.retryType||'evidence',uploadId,year:currentYear,
      opdId:button.dataset.retryOpd||undefined,subunsur:button.dataset.retrySub||undefined,
      paramId:button.dataset.retryParam||undefined,level:button.dataset.retryLevel||undefined,
      reportType:button.dataset.retryReport||undefined,followupId:button.dataset.retryFollowup||undefined};
    const result=await callServerWithRetry('retryDriveBackup',payload,1);
    button.textContent=result?.syncStatus==='done'?'Sudah tersinkron':(result?.busy?'Sedang diproses':'Retry diprioritaskan');
    button.title=result?.message||'R2 tetap aman; Google Drive akan diproses oleh worker.';
    // The worker reports completion over realtime. Keep a visible user-friendly
    // state without polling or bulk-refreshing all OPD data from every browser.
  }catch(err){setUiLabel(button,'alert','Retry gagal — coba lagi');button.title=String(err?.message||err);button.disabled=false;}
  finally{driveRetryInFlight.delete(uploadId);if(button.disabled&&button.textContent.trim().startsWith('Retry diprioritaskan')){setTimeout(()=>{if(button.isConnected){button.disabled=false;setUiLabel(button,'refresh',original);}},12000);}else if(button.textContent.trim().startsWith('Sedang diproses'))setTimeout(()=>{if(button.isConnected){button.disabled=false;setUiLabel(button,'refresh',original);}},12000);}
});

async function autoRetryPendingDriveBackups(){
  // Deliberately disabled: D1 outbox + Queue consumer + cron dispatcher own Drive retries.
  return;
}
function removeUploadedFile(opdId, subCode, paramId, level, fileUrl, fileIndex) {
  const row = rows.find(r => String(r.id) === String(opdId));
  if (!row) return;
  const holder = row.subunsurs?.[subCode]?.[paramId];
  const files = Array.isArray(holder?.['files' + level]) ? holder['files' + level] : [];
  // Support BOTH formats that exist in older data: plain URL strings and
  // modern file objects {url, fileName, gdriveId, uploadId, ...}.
  const parsedFileIndex = Number.isInteger(Number(fileIndex)) ? Number(fileIndex) : -1;
  const indexedFile = parsedFileIndex >= 0 && parsedFileIndex < files.length ? files[parsedFileIndex] : null;
  const fileObj = indexedFile ?? files.find(f =>
    (typeof f === 'string' && f === fileUrl) ||
    (f && typeof f === 'object' && f.url === fileUrl)
  );
  const fileName = typeof fileObj === 'string'
    ? (decodeURIComponent(String(fileObj).split('?')[0].split('/').pop() || 'File'))
    : (fileObj?.fileName || fileObj?.name || 'File');
  fileToDelete = {
    opdId,
    subCode,
    paramId,
    level,
    fileUrl,
    fileName,
    gdriveId: (fileObj && typeof fileObj === 'object') ? (fileObj.gdriveId || fileObj.googleDriveId || null) : null,
    uploadId: (fileObj && typeof fileObj === 'object') ? (fileObj.uploadId || null) : null,
    r2Key: (fileObj && typeof fileObj === 'object') ? (fileObj.r2Key || null) : null,
    fileIndex: parsedFileIndex
  };
  document.getElementById('fileDeleteMessage').textContent = `Yakin ingin menghapus file "${fileName}"?`;
  document.getElementById('fileDeleteModal').classList.add('active');
}

function closeFileDeleteModal() {
  document.getElementById('fileDeleteModal')?.classList.remove('active');
  fileToDelete = null;
  isDeletingFile = false;
  const btnOk = document.getElementById('fileDeleteOk');
  if (btnOk) {
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Hapus';
  }
}

document.getElementById('fileDeleteCancel')?.addEventListener('click', closeFileDeleteModal);

document.getElementById('fileDeleteOk').addEventListener('click', async function() {
  if (isDeletingFile || !fileToDelete) return;
  isDeletingFile = true;
  const btnOk = this;
  const resetDeleteUi = () => {
    document.getElementById('fileDeleteModal')?.classList.remove('active');
    fileToDelete = null;
    isDeletingFile = false;
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Hapus';
  };

  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Menghapus...');

  const { opdId, subCode, paramId, level, fileUrl, fileName, gdriveId, uploadId, r2Key, fileIndex } = fileToDelete;
  const row = rows.find(r => String(r.id) === String(opdId));

  if (!row) {
    resetDeleteUi();
    showWarning('OPD/file tidak ditemukan pada data yang sedang tampil.');
    return;
  }

  try {
    const result = await callServerWithRetry('deleteFile', {
      fileUrl,
      fileName,
      gdriveId,
      uploadId,
      r2Key,
      fileIndex,
      opdId,
      subunsur: subCode,
      paramId,
      level,
      year: currentYear
    }, 3);

    if (result.status === 'error') {
      throw new Error(result.message || 'Gagal menghapus file.');
    }

    // Jangan mengandalkan snapshot browser untuk menentukan file yang terhapus.
    // Ambil ulang data authoritative dari D1 agar file lama/legacy dan
    // posisi array yang berubah tetap konsisten.
    await loadData();
    resetDeleteUi();

    if (result.r2DeleteWarning || result.driveDeleteWarning) {
      showWarning(
        'File dihapus dari daftar evidence.' +
        (result.driveDeleteWarning ? ' Peringatan Google Drive: ' + result.driveDeleteWarning : '') +
        (result.r2DeleteWarning ? ' Peringatan R2: ' + result.r2DeleteWarning : '')
      );
    } else {
      showWarning('File berhasil dihapus.');
    }
  } catch (err) {
    // Backend versi sebelumnya dapat mengembalikan 409 setelah metadata terhapus.
    // Tangani partial-delete agar modal tidak terkunci pada "Menghapus...".
    if (err?.status === 409 && err?.data?.metadataDeleted) {
      try { await loadData(); } catch {}
      resetDeleteUi();
      showWarning(
        'File sudah dihapus dari daftar evidence, tetapi salinan Google Drive belum terhapus. ' +
        (err.data?.message || 'Periksa koneksi/akses Google Drive lalu hapus salinan tersebut.')
      );
      return;
    }

    resetDeleteUi();
    showWarning('Gagal hapus: ' + (err.message || err));
  }
});

function collectModalChanges() {
  if (!editingRowId) return [];
  const row = rows.find(r => r.id === editingRowId);
  if (!row) return [];
  const changes = [];
  document.querySelectorAll('#subunsurContainer select[data-sub]').forEach(el => {
    const subCode=el.dataset.sub, paramId=el.dataset.param;
    const value=parseInt(el.value)||0;
    const oldValue=Number(editingSubunsurSnapshot?.[subCode]?.[paramId]?.level||0);
    if(value!==oldValue) changes.push({subCode,paramId,field:'level',value});
  });
  document.querySelectorAll('#subunsurContainer textarea[data-sub]').forEach(el => {
    const subCode=el.dataset.sub, paramId=el.dataset.param, field=el.dataset.field;
    const value=el.value;
    const oldValue=String(editingSubunsurSnapshot?.[subCode]?.[paramId]?.[field]||'');
    if(value!==oldValue) changes.push({subCode,paramId,field,value});
  });
  return changes;
}

function scheduleModalServerAutosave() {
  clearTimeout(modalAutosaveTimer);
  if (!editingRowId || !isEditModalOpen()) return;
  writeModalDraftNow();
  modalAutosaveTimer=setTimeout(async()=>{
    if(modalAutosaveRunning || !editingRowId || !isEditModalOpen()) return;
    const row=rows.find(r=>r.id===editingRowId); if(!row) return;
    const changes=collectModalChanges();
    if(!changes.length) return;
    modalAutosaveRunning=true;
    const st=document.getElementById('modalSaveStatus');
    if(st){st.style.display='block';st.style.color='#1e40af';setUiLabel(st,'save','Autosave: menyimpan perubahan...');}
    const saveParams={opdId:row.id,year:currentYear,changes};
    try{
      const saved=await callServerWithRetry('saveSubunsur',saveParams,3);
      if(saved?.subunsurs && typeof saved.subunsurs==='object'){ row.subunsurs = saved.subunsurs; }
      if(saved?.nilaiStrukturProses!=null){row.nilaiStrukturProses=saved.nilaiStrukturProses;row.sa=saved.nilaiStrukturProses;}
      if(saved?.strukturProsesStatus!=null) row.strukturProsesStatus=saved.strukturProsesStatus;
      // Pull the authoritative row after the write so the UI snapshot can never
      // fall back to a stale/default value.
      const fresh=await fetchAuthoritativeRow(row.id);
      if(fresh){ row=fresh; }
      editingSubunsurSnapshot=JSON.parse(JSON.stringify(row.subunsurs||{}));
      clearModalDraft();
      if(st){st.style.color='#16a34a';setUiLabel(st,'check','Autosave tersimpan di server');}
      render();
      updateKpisLocal();
    }catch(err){
      if(isNetworkError(err)||!navigator.onLine||err.transient){
        queueOfflineSave('saveSubunsur',saveParams,err.message||'Koneksi bermasalah');
        if(st){st.style.color='#b45309';setUiLabel(st,'offline','Offline: perubahan tersimpan di perangkat dan akan dikirim otomatis.');}
      }else if(st){st.style.color='#dc2626';st.textContent='Autosave gagal: '+(err.message||err);}
    }finally{
      modalAutosaveRunning=false;
    }
  },1200);
}

// ====== MODAL SAVE EDIT SUBUNSUR ======
document.getElementById('modalSave').addEventListener('click', async function() {
  if (!editingRowId || this.disabled) return;
  // If autosave is currently writing, wait for that write instead of silently
  // ignoring the user's explicit Save click.
  while (modalAutosaveRunning) {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (!isEditModalOpen()) return;
  }
  clearTimeout(modalAutosaveTimer);
  const saveBtn = this;
  saveBtn.disabled = true;
  const originalSaveText = saveBtn.textContent;
  setUiLabel(saveBtn,'clock','Menyimpan...');
  writeModalDraftNow();
  const row = rows.find(r => r.id === editingRowId);
  if (!row) return;

  const selects = document.querySelectorAll('#subunsurContainer select[data-sub]');
  const textareas = document.querySelectorAll('#subunsurContainer textarea[data-sub]');
  const changes = [];

  selects.forEach(el => {
    const subCode = el.dataset.sub, paramId = el.dataset.param;
    if (!row.subunsurs[subCode]) row.subunsurs[subCode] = {};
    if (!row.subunsurs[subCode][paramId]) row.subunsurs[subCode][paramId] = { level: 0 };
    const value = parseInt(el.value) || 0;
    const oldValue = Number(editingSubunsurSnapshot?.[subCode]?.[paramId]?.level || 0);
    row.subunsurs[subCode][paramId].level = value;
    row.parameterLevels = row.parameterLevels || {};
    row.parameterLevels[`${subCode}|${paramId}`] = value;
    if (value !== oldValue) changes.push({subCode, paramId, field:'level', value});
  });

  textareas.forEach(el => {
    const subCode = el.dataset.sub, paramId = el.dataset.param, field = el.dataset.field;
    if (!row.subunsurs[subCode]) row.subunsurs[subCode] = {};
    if (!row.subunsurs[subCode][paramId]) row.subunsurs[subCode][paramId] = { level: 0 };
    const value = el.value;
    const oldValue = String(editingSubunsurSnapshot?.[subCode]?.[paramId]?.[field] || '');
    row.subunsurs[subCode][paramId][field] = value;
    if (value !== oldValue) changes.push({subCode, paramId, field, value});
  });

  row.nilaiStrukturProses = calculateSA(row);
  row.sa = row.nilaiStrukturProses;
  const modalStatus = document.getElementById('modalSaveStatus');
  modalStatus.style.display = 'block';
  modalStatus.style.color = '#1e40af';

  if (!changes.length) {
    modalStatus.style.color = '#16a34a';
    setUiLabel(modalStatus,'check','Tidak ada perubahan baru.');
    clearModalDraft();
    setTimeout(() => { closeEditModal(); render(); }, 500);
    saveBtn.disabled = false;
    saveBtn.textContent = originalSaveText;
    return;
  }

  setUiLabel(modalStatus,'clock','Menyimpan perubahan...');
  const saveParams = {opdId:row.id, year:currentYear, changes};
  try {
    const saved=await callServerWithRetry('saveSubunsur', saveParams);
    if(saved?.subunsurs && typeof saved.subunsurs==='object') row.subunsurs=saved.subunsurs;
    if(saved?.nilaiStrukturProses!=null){row.nilaiStrukturProses=saved.nilaiStrukturProses;row.sa=saved.nilaiStrukturProses;}
    if(saved?.strukturProsesStatus!=null) row.strukturProsesStatus=saved.strukturProsesStatus;
    const fresh=await fetchAuthoritativeRow(row.id);
    if(fresh) rows[rows.findIndex(r=>r.id===row.id)] = fresh;
    modalStatus.style.color = '#16a34a';
    setUiLabel(modalStatus,'check','Perubahan berhasil disimpan!');
    clearModalDraft();
    if(fresh) editingSubunsurSnapshot=JSON.parse(JSON.stringify(fresh.subunsurs||{}));
    updateKpisLocal();
    render();
    setTimeout(() => { closeEditModal(); }, 600);
  } catch (err) {
    if (isNetworkError(err) || !navigator.onLine || err.transient) {
      queueOfflineSave('saveSubunsur', saveParams, err.message);
      modalStatus.style.color = '#b45309';
      setUiLabel(modalStatus,'offline','Koneksi bermasalah. Perubahan tersimpan di perangkat dan akan dikirim otomatis.');
    } else {
      modalStatus.style.color = '#dc2626';
      modalStatus.textContent = 'Gagal menyimpan! ' + (err.message || err);
    }
  }
  saveBtn.disabled = false;
  saveBtn.textContent = originalSaveText;
});

// ====== TAMBAH OPD ======
document.getElementById('btnAdd').addEventListener('click', () => {
  const nameInput=document.getElementById('addOpdNameInput');if(nameInput)nameInput.value='';
  document.getElementById('addOpdModal').classList.add('active');
  setTimeout(()=>nameInput?.focus(),50);
});
document.getElementById('addOpdCancel').addEventListener('click', function() {
  document.getElementById('addOpdModal').classList.remove('active');
});
document.getElementById('addOpdOk').addEventListener('click', async function() {
  if (isAddingOpd) return;
  const nameInput=document.getElementById('addOpdNameInput');
  const opdName=String(nameInput?.value||'').trim();
  if(!opdName){alert('Nama OPD wajib diisi.');nameInput?.focus();return;}
  const normalized=opdName.toLocaleUpperCase('id-ID').replace(/[^A-Z0-9]+/g,' ').trim();
  if(rows.some(r=>String(r.opd||'').toLocaleUpperCase('id-ID').replace(/[^A-Z0-9]+/g,' ').trim()===normalized)){alert('Nama OPD sudah ada pada tahun yang dipilih.');return;}
  isAddingOpd = true;
  const btnOk = document.getElementById('addOpdOk');
  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Menambahkan...');
  try {
    const newOpd = { id:'r'+Math.random().toString(36).slice(2,9), opd:opdName, sa:0, nilaiStrukturProses:0, nilaiMaturitas:0, nilaiKapabilitasApip:0, evidence:'Belum', qaApip:'Belum', mri:0, iepk:0, rtp:'Belum', status:'Belum', strukturProsesStatus:'Belum', subunsurs:{}, kkData:{}, kkRtpData:{}, rtpEvidence:[], pmSpipReports:[], pmSpipFolder:'Laporan Hasil PM SPIP', rrRtpReports:[], rrRtpFolder:'Laporan Pemantauan RR_RTP' };
    Object.keys(SUBUNSUR_DATA).forEach(subCode => {
      newOpd.subunsurs[subCode] = {};
      SUBUNSUR_DATA[subCode].params.forEach(param => { newOpd.subunsurs[subCode][param.id] = { level: 0 }; });
    });
    rows.push(newOpd);
    render();
    try {
      await callServerWithRetry('saveRow',{year:currentYear,row:newOpd});
    } catch (err) {
      if (isNetworkError(err) || !navigator.onLine || err.transient) {
        queueOfflineSave('saveRow', { year: currentYear, row: newOpd }, err.message);
      } else {
        throw err;
      }
    }
    document.getElementById('addOpdModal').classList.remove('active');
    if(nameInput)nameInput.value='';
    if(document.getElementById('accountManagementModal')?.classList.contains('active'))populateAccountOpdOptions();
  } catch(err) {
    alert('Gagal menambahkan OPD: '+(err?.message||err));
  } finally {
    isAddingOpd = false;
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Tambahkan';
  }
});

// ====== KOSONGKAN ======
document.getElementById('btnClear').addEventListener('click', function() {
  deleteTargetId = 'all';
  document.getElementById('confirmMessage').textContent = 'Yakin ingin menghapus semua data OPD?';
  document.getElementById('confirmModal').classList.add('active');
});

// ====== TAMBAH TAHUN ======
document.getElementById('btnAddYear').addEventListener('click', function() {
  const select = document.getElementById('yearSelect');
  const options = Array.from(select.options).map(o => o.value);
  let maxYear = options.length ? Math.max(...options.map(Number)).toString() : currentYear;
  const newYear = (parseInt(maxYear) + 1).toString();
  document.getElementById('newYearPreview').textContent = newYear;
  document.getElementById('newYearBadge').textContent = newYear;
  document.getElementById('addYearModal').classList.add('active');
});
document.getElementById('addYearCancel').addEventListener('click', function() {
  document.getElementById('addYearModal').classList.remove('active');
});
document.getElementById('addYearOk').addEventListener('click', async function() {
  if (isAddingYear) return;
  isAddingYear = true;
  const btnOk = document.getElementById('addYearOk');
  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Menambahkan...');
  const newYear = document.getElementById('newYearBadge').textContent;
  const status = document.getElementById('saveStatus');
  setUiLabel(status,'clock','Menambahkan tahun...');
  try {
    const result = await callServer('addYear', { year: newYear });
    if (result.status === 'success') {
      await loadYears();
      currentYear = newYear;
      document.getElementById('yearSelect').value = newYear;
      await loadData();
    } else {
      showWarning(' ' + result.message);
    }
    status.textContent = ' ' + result.message;
    setTimeout(() => { status.textContent = ''; }, 2000);
  } catch (err) {
    status.textContent = ' ' + err.message;
    showWarning('Gagal menambahkan tahun: ' + err.message);
  }
  document.getElementById('addYearModal').classList.remove('active');
  isAddingYear = false;
  btnOk.disabled = false;
  btnOk.textContent = 'Ya, Tambahkan';
});

// ====== HAPUS TAHUN ======
document.getElementById('btnDeleteYear').addEventListener('click', function() {
  const year = document.getElementById('yearSelect').value;
  if (!year) return;
  if (year === String(new Date().getFullYear())) {
    showWarning('Tahun berjalan tidak dapat dihapus.');
    return;
  }
  document.getElementById('deleteYearMessage').textContent = `Yakin ingin menghapus tahun ${year}? Semua data OPD untuk tahun ini akan hilang.`;
  document.getElementById('deleteYearPassword').value = '';
  document.getElementById('deleteYearError').style.display = 'none';
  document.getElementById('deleteYearModal').classList.add('active');
});
document.getElementById('deleteYearCancel').addEventListener('click', function() {
  document.getElementById('deleteYearModal').classList.remove('active');
});
document.getElementById('toggleDeleteYearPassword').addEventListener('click', function() {
  const input = document.getElementById('deleteYearPassword');
  if (input.type === 'password') {
    input.type = 'text';
    this.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  } else {
    input.type = 'password';
    this.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  }
});
document.getElementById('deleteYearOk').addEventListener('click', async function() {
  if (isDeletingYear) return;
  isDeletingYear = true;
  const btnOk = this;
  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Menghapus...');
  const year = document.getElementById('yearSelect').value;
  const password = document.getElementById('deleteYearPassword').value.trim();
  const errorDiv = document.getElementById('deleteYearError');
  try {
    const valid = await verifyDelete(password);
    if (!valid) {
      setUiLabel(errorDiv,'close','Password hapus salah!');
      errorDiv.style.display = 'block';
      errorDiv.style.background = '#fee2e2';
      errorDiv.style.color = '#dc2626';
      return;
    }
    const result = await callServer('deleteYear', { year });
    if (result.status === 'error') {
      errorDiv.textContent = ' ' + result.message;
      errorDiv.style.display = 'block';
      errorDiv.style.background = '#fee2e2';
      errorDiv.style.color = '#dc2626';
      return;
    }
    await loadYears();
    currentYear = String(new Date().getFullYear());
    document.getElementById('yearSelect').value = currentYear;
    await loadData();
    document.getElementById('deleteYearModal').classList.remove('active');
    showWarning('Tahun berhasil dihapus.');
  } catch (err) {
    errorDiv.textContent = ' ' + err.message;
    errorDiv.style.display = 'block';
    errorDiv.style.background = '#fee2e2';
    errorDiv.style.color = '#dc2626';
  } finally {
    isDeletingYear = false;
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Hapus Tahun';
  }
});

// ====== GANTI TAHUN ======
document.getElementById('yearSelect').addEventListener('change', function() {
  currentYear = this.value;
  document.getElementById('currentYearLabel').textContent = currentYear;
  connectRealtime();
  loadData();
  // If the LHE follow-up modal stays open while the budget year changes, refresh its
  // target-year banner and load the rows that actually belong to the newly selected year.
  if(document.getElementById('lheFollowupModal')?.classList.contains('active')){
    lheRefreshYearLabels();
    loadLheTemplates().catch(err=>lheStatus('Gagal memperbarui tahun tindak lanjut: '+(err.message||err),'error'));
    loadLheFollowups();
  }
});

// ====== BACKUP ======
let backupToRestore = null;
let backupToDelete = null;

document.getElementById('btnBackup').addEventListener('click', function() {
  document.getElementById('backupYearLabel').textContent = currentYear;
  document.getElementById('backupModal').classList.add('active');
  loadBackupList();
});
document.getElementById('backupCancel').addEventListener('click', function() {
  document.getElementById('backupModal').classList.remove('active');
});

document.getElementById('backupNew').addEventListener('click', function() {
  document.getElementById('confirmBackupModal').classList.add('active');
});

document.getElementById('confirmBackupCancel').addEventListener('click', function() {
  document.getElementById('confirmBackupModal').classList.remove('active');
});

document.getElementById('confirmBackupOk').addEventListener('click', async function() {
  document.getElementById('confirmBackupModal').classList.remove('active');
  if (isCreatingBackup) return;
  isCreatingBackup = true;
  const btnOk = this;
  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Membuat...');
  
  const year = currentYear;
  const status = document.getElementById('saveStatus');
  setUiLabel(status,'clock','Membuat backup...');
  try {
    const result = await callServer('createBackup', { year });
    status.textContent = ' ' + result.message;
    setTimeout(() => { status.textContent = ''; }, 2000);
    loadBackupList();
  } catch (err) {
    status.textContent = ' ' + err.message;
  } finally {
    isCreatingBackup = false;
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Buat';
  }
});

        async function loadBackupList() {
      const container = document.getElementById('backupListContainer');
      const empty = document.getElementById('backupEmpty');
      const year = currentYear;
      try {
        const backups = await callServer('listBackups', { year });
        
        if (!Array.isArray(backups) || backups.length === 0) {
          container.innerHTML = '';
          empty.style.display = 'block';
          return;
        }
        
        empty.style.display = 'none';
        container.innerHTML = '';
        
        backups.forEach(backup => {
          if (!backup) return;
          
          const div = document.createElement('div');
          div.className = 'backup-item';
          const safeFileName = backup.fileName ? backup.fileName.replace(/'/g, "\\'") : '';
          
          div.innerHTML = `
            <span class="backup-info">
              <strong>${backup.timestamp || 'Tanggal tidak valid'}</strong><br>
              <small>${backup.size || 0} KB · ${backup.count || 0} OPD</small>
            </span>
            <div class="backup-actions">
              <button class="restore-btn" onclick="restoreBackup('${safeFileName}', '${year}')"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Pulihkan</button>
              <button class="delete-btn" onclick="openConfirmDeleteBackup('${safeFileName}', '${year}')"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-trash"/></svg></button>
            </div>
          `;
          container.appendChild(div);
        });
      } catch (e) {
        console.error('Gagal load backup:', e);
        container.innerHTML = '<div style="color:red; text-align:center; padding:20px;">Gagal memuat daftar backup: ' + (e.message || 'Error tidak diketahui') + '</div>';
        empty.style.display = 'none';
      }
    }

function restoreBackup(fileName, year) {
  backupToRestore = { fileName, year };
  document.getElementById('confirmRestoreMessage').textContent = `Yakin ingin memulihkan data dari backup "${fileName}"?`;
  document.getElementById('confirmRestoreModal').classList.add('active');
}

document.getElementById('confirmRestoreCancel').addEventListener('click', function() {
  document.getElementById('confirmRestoreModal').classList.remove('active');
  backupToRestore = null;
});

document.getElementById('confirmRestoreOk').addEventListener('click', async function() {
  if (!backupToRestore) return;
  if (isRestoringBackup) return;
  isRestoringBackup = true;
  const btnOk = this;
  btnOk.disabled = true;
  setUiLabel(btnOk,'clock','Memulihkan...');
  const { fileName, year } = backupToRestore;
  document.getElementById('confirmRestoreModal').classList.remove('active');
  const status = document.getElementById('saveStatus');
  setUiLabel(status,'clock','Memulihkan backup...');
  try {
    const result = await callServer('restoreBackup', { fileName, year });
    if (result.status === 'success') {
      await loadData();
      setUiLabel(status,'check','Data berhasil dipulihkan!');
    } else {
      status.textContent = ' ' + result.message;
    }
    setTimeout(() => { status.textContent = ''; }, 2000);
    loadBackupList();
  } catch (err) {
    status.textContent = ' ' + err.message;
  } finally {
    isRestoringBackup = false;
    btnOk.disabled = false;
    btnOk.textContent = 'Ya, Pulihkan';
    backupToRestore = null;
  }
});

function openConfirmDeleteBackup(fileName, year) {
  backupToDelete = { fileName, year };
  document.getElementById('confirmDeleteBackupModal').classList.add('active');
}

document.getElementById('confirmDeleteBackupCancel').addEventListener('click', function() {
  document.getElementById('confirmDeleteBackupModal').classList.remove('active');
  backupToDelete = null;
});

document.getElementById('confirmDeleteBackupOk').addEventListener('click', async function() {
  if (backupToDelete) {
    const { fileName, year } = backupToDelete;
    const btnOk = this;
    btnOk.disabled = true;
    setUiLabel(btnOk,'clock','Menghapus...');
    document.getElementById('confirmDeleteBackupModal').classList.remove('active');
    const status = document.getElementById('saveStatus');
    setUiLabel(status,'clock','Menghapus backup...');
    try {
      const result = await callServer('deleteBackup', { fileName, year });
      status.textContent = ' ' + result.message;
      setTimeout(() => { status.textContent = ''; }, 2000);
      loadBackupList();
    } catch (err) {
      status.textContent = ' ' + err.message;
    } finally {
      btnOk.disabled = false;
      btnOk.textContent = 'Ya, Hapus';
    }
    backupToDelete = null;
  }
});

// ====== UBAH NAMA OPD ======
let editingNameRowId = null;
function openEditNameModal(id) {
  editingNameRowId = id;
  const row = rows.find(r => r.id === id);
  if (!row) return;
  document.getElementById('editNameInput').value = row.opd || '';
  document.getElementById('editNameModal').classList.add('active');
}
document.getElementById('editNameCancel').addEventListener('click', function() {
  document.getElementById('editNameModal').classList.remove('active');
});
document.getElementById('editNameOk').addEventListener('click', function() {
  const row = rows.find(r => r.id === editingNameRowId);
  if (!row) return;
  const newName = document.getElementById('editNameInput').value.trim();
  if (newName === '' || newName === row.opd) {
    document.getElementById('editNameModal').classList.remove('active');
    return;
  }
  document.getElementById('confirmNameMessage').textContent = `Apakah Anda yakin ingin mengubah nama dari "${row.opd}" menjadi "${newName}"?`;
  document.getElementById('confirmNameModal').classList.add('active');
  window._pendingName = { id: row.id, newName: newName };
});
document.getElementById('confirmNameCancel').addEventListener('click', function() {
  document.getElementById('confirmNameModal').classList.remove('active');
});
document.getElementById('confirmNameOk').addEventListener('click', async function() {
  if (window._pendingName) {
    const row = rows.find(r => r.id === window._pendingName.id);
    if (row) {
      row.opd = window._pendingName.newName;
      render();
      try {
        await callServerWithRetry('saveField',{opdId:row.id,field:'opd',value:row.opd,year:currentYear});
      } catch (err) {
        if (isNetworkError(err) || !navigator.onLine || err.transient) {
          queueOfflineSave('saveField',{opdId:row.id,field:'opd',value:row.opd,year:currentYear},err.message);
        } else {
          throw err;
        }
      }
    }
    window._pendingName = null;
  }
  document.getElementById('confirmNameModal').classList.remove('active');
  document.getElementById('editNameModal').classList.remove('active');
});

window.addEventListener('beforeunload', event => {
  if(isEditModalOpen())writeModalDraftNow();
  // Once R2 has acknowledged a file, the server-side queue continues without the browser.
  // While browser-origin bytes are still pending, warn and keep an IndexedDB copy for next session.
  if(pendingUploadFiles.size>0){event.preventDefault();event.returnValue='';}
});
window.addEventListener('pagehide', () => { if (isEditModalOpen()) writeModalDraftNow(); });

// ====== MODAL WARNING ======
document.getElementById('warningOk').addEventListener('click', function() {
  document.getElementById('warningModal').classList.remove('active');
});

function showWarning(message) {
  setUiLabel(document.getElementById('warningMessage'),/berhasil|sudah|tersimpan/i.test(message)?'check':'alert',message);
  document.getElementById('warningModal').classList.add('active');
}

// Tarik nilai master live dari Google Sheets (jika ID master dikonfigurasi). Snapshot lokal tetap menjadi fallback agar aplikasi dapat terbuka saat layanan Google sementara gagal.
function liveEvidenceLines(value){const out=[];String(value??'').replace(/\r/g,'').split('\n').forEach(raw=>{const line=raw.trim().replace(/^[•●▪◦\-–—*\d]+[.)\s-]*/,'').trim();if(line&&!out.includes(line))out.push(line);});return out;}
function applyLiveKkMasterRows(master,payload){
  if(!master||!payload?.live||!payload.sheets)return master;
  const originalMaster=master;master=JSON.parse(JSON.stringify(master));
  const stageMap={A:'A – Perbaikan Berkelanjutan',B:'B – Evaluasi & Tindak Lanjut',C:'C – Implementasi',D:'D – Komunikasi & Pemahaman',E:'E – Kebijakan/Formalitas'};
  const prevGroups=new Map((master.mergedEvidence?.groups||[]).map(g=>[`${g.subCode}|${g.parameterKey}`,g]));
  (master.targets||[]).forEach(target=>{
    const code=String(target.code||'').toUpperCase();const sourceRows=payload.sheets[code];if(!Array.isArray(sourceRows)||!sourceRows.length)throw new Error(`Master ${code} kosong atau belum tersedia; pemetaan terakhir dipertahankan.`);
    const oldMap=new Map((target.parameters||[]).map(p=>[`${p.subCode}|${p.paramId}`,p]));
    const parsed=[];let currentSubCode='',currentSubName='',currentParam=null;
    sourceRows.forEach((row,index)=>{
      const vals=Array.isArray(row)?row:[];const val=i=>String(vals[i]??'').trim();
      if(/^\d+\.\d+\.?$/.test(val(0))){currentSubCode=val(0).replace(/\.$/,'');currentSubName=val(1);currentParam=null;}
      if(currentSubCode&&/^(?:\d+\.\d+\.)?\d+\.?$/.test(val(2))&&val(3)){
        const no=Number(val(2).replace(/\.$/,'').split('.').pop());const paramId=`${currentSubCode}.${no}`;const old=oldMap.get(`${currentSubCode}|${paramId}`)||{};
        currentParam={...old,subCode:currentSubCode,subunsur:currentSubName||old.subunsur||'',no,paramId,uraianParameter:val(3),kodeParameter:val(4),mri:val(5)||'-',iepk:val(6)||'-',target:code,sheet:payload.sheetNames?.[code]||target.sheet||'',workbookRow:index+1,gradeRows:[],grades:{}};
        parsed.push(currentParam);
      }
      const grade=val(7).toUpperCase();if(currentParam&&['A','B','C','D','E'].includes(grade)){
        const oldGrade=currentParam.grades?.[grade]||oldMap.get(`${currentParam.subCode}|${currentParam.paramId}`)?.grades?.[grade]||{};
        const lines=liveEvidenceLines(val(11));const rowNo=index+1;currentParam.gradeRows.push(rowNo);
        currentParam.grades[grade]={...oldGrade,grade,level:{A:5,B:4,C:3,D:2,E:1}[grade],stage:oldGrade.stage||stageMap[grade],kriteria:val(8),penjelasan:val(9),caraPengujian:val(10),evidenceDisarankan:lines,evidenceSource:`Google Sheets · ${payload.sheetNames?.[code]||target.sheet||code} · kolom L · baris ${rowNo}`,workbookRow:rowNo,evidenceByTarget:[{targetCode:code,targetLabel:`${code} · ${payload.sheetNames?.[code]||target.sheet||code}`,workbookRow:rowNo,lines}]};
      }
    });
    // The live master is authoritative for structure as well as text: newly added source parameters appear on the next load.
    const valid=parsed.filter(p=>Object.keys(p.grades||{}).length>0).map(p=>{
      p.evidenceKey=p.evidenceKey||`SP-${String(p.subCode).replace(/\./g,'_')}-${p.no}-${code}`;
      p.gradeRows=['A','B','C','D','E'].map(g=>Number(p.grades?.[g]?.workbookRow||0)).filter(Boolean);
      p.workbookRow=Number(p.grades?.A?.workbookRow||p.workbookRow||0);
      p.resultInput=p.resultInput||{hasilPengujianColumn:'M',gradeResultColumn:'N',aoiClusterColumn:'O',aoiDescColumn:'P',causeClusterColumn:'Q',causeDescColumn:'R',conclusionColumn:'R'};
      return p;
    });
    if(!valid.length||valid.some(p=>['A','B','C','D','E'].some(g=>!p.grades[g])))throw new Error(`Master ${code} belum terbaca lengkap (Grade A–E); pemetaan terakhir dipertahankan.`);
    if(valid.length){target.parameters=valid;target.parameterCount=valid.length;target.sheet=payload.sheetNames?.[code]||target.sheet;target.subunsurCount=new Set(valid.map(p=>p.subCode)).size;}
  });
  const grouped=new Map();
  (master.targets||[]).forEach(target=>(target.parameters||[]).forEach(p=>{
    const key=`${p.subCode}|${p.paramId}`;let group=grouped.get(key);
    if(!group){const old=prevGroups.get(key);group={...(old||{}),groupId:old?.groupId||`SP-${String(p.subCode).replace(/\./g,'_')}-${p.no}`,subCode:p.subCode,subunsur:p.subunsur,parameterNo:p.no,parameterKey:p.paramId,targets:[],variantCount:0,sharedAcrossTargets:false,evidenceKeys:[],variants:[]};grouped.set(key,group);}
    const code=String(target.code||'').toUpperCase();const variantKey=p.evidenceKey||`SP-${String(p.subCode).replace(/\./g,'_')}-${p.no}-${code}`;
    const grades={};Object.entries(p.grades||{}).forEach(([g,value])=>{grades[g]={...value,evidenceByTarget:[{targetCode:code,targetLabel:`${code} · ${target.sheet||code}`,workbookRow:value.workbookRow,lines:Array.isArray(value.evidenceDisarankan)?value.evidenceDisarankan:[]}]};});
    const variant={variantKey,targets:[code],shared:false,primaryTarget:code,targetLabels:[`${code} · ${target.sheet||code}`],uraianParameter:p.uraianParameter,kodeParameter:p.kodeParameter,mri:p.mri,iepk:p.iepk,sourceRows:{[code]:p.workbookRow},grades,resultInput:p.resultInput};
    const shared=group.variants.find(v=>v.variantKey===variantKey);
    if(shared){
      if(!shared.targets.includes(code))shared.targets.push(code);
      shared.shared=shared.targets.length>1;shared.targetLabels.push(...variant.targetLabels);Object.assign(shared.sourceRows,variant.sourceRows);
      for(const [grade,value] of Object.entries(grades)){
        if(!shared.grades[grade])shared.grades[grade]=value;
        else shared.grades[grade].evidenceByTarget.push(...value.evidenceByTarget);
      }
    }else group.variants.push(variant);
    group.sharedAcrossTargets=group.variants.some(v=>v.shared);
    if(!group.targets.includes(code))group.targets.push(code);if(!group.evidenceKeys.includes(variantKey))group.evidenceKeys.push(variantKey);group.variantCount=group.variants.length;
  }));
  master.mergedEvidence={...(master.mergedEvidence||{}),groups:[...grouped.values()]};
  master.parameterBlocksTotal=(master.targets||[]).reduce((sum,t)=>sum+(t.parameters||[]).length,0);
  master.liveSourceStatus={live:true,masterKind:payload.masterKind,masterSpreadsheetId:payload.masterSpreadsheetId,updatedAt:payload.updatedAt,sheetNames:payload.sheetNames};
  Object.assign(originalMaster,master);
  return originalMaster;
}
async function refreshMasterFromGoogleSheet(master,kind,forceRefresh=false){
  try{const result=await callServerWithRetry('getKkMasterSheetRows',{masterKind:kind,forceRefresh},0);if(result?.live)return applyLiveKkMasterRows(master,result);if(master)master.liveSourceStatus={live:false,message:result?.message||'Memakai snapshot master lokal.'};}
  catch(err){if(master)master.liveSourceStatus={live:false,message:String(err?.message||err).slice(0,200)};}
  return master;
}

// Pemisahan target berdasarkan OPD. Satu master tetap dipakai bersama, tetapi target input dan evidence ditampilkan sesuai lingkup.
function normalizeAssessmentOrgName(value){return String(value?.opd||value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim();}
function assessmentOrgProfile(value){const n=normalizeAssessmentOrgName(value);if(n.includes('INSPEKTORAT'))return 'INSPEKTORAT';if(n.includes('BPKAD')||(n.includes('PENGELOLA KEUANGAN')&&n.includes('ASET DAERAH')))return 'BPKAD';if(n.includes('BP4D')||n.includes('BAPPELITBANGDA')||(n.includes('BADAN PERENCANAAN PEMBANGUNAN')&&n.includes('PENELITIAN')&&n.includes('PENGEMBANGAN')))return 'BP4D';return 'OPD';}
function assessmentAllowedTargets(value){const p=assessmentOrgProfile(value);if(p==='BPKAD')return ['T1','T2','T3'];if(p==='INSPEKTORAT')return ['T1','T4'];return ['T1'];}
function assessmentTargetLabel(code){return ({T1:'T1 · KK3.1 (seluruh OPD)',T2:'T2 · KK3.2 (BPKAD)',T3:'T3 · KK3.3 (BPKAD)',T4:'T4 · KK3.4 (Inspektorat)'})[String(code||'').toUpperCase()]||String(code||'');}
function assessmentScopeDescription(value){const p=assessmentOrgProfile(value);if(p==='BPKAD')return 'Cakupan penilaian: T1 untuk seluruh OPD, T2 (keuangan) dan T3 (aset) khusus BPKAD.';if(p==='INSPEKTORAT')return 'Cakupan penilaian: T1 untuk seluruh OPD dan T4 (ketaatan) khusus Inspektorat.';if(p==='BP4D')return 'Cakupan penilaian: T1 serta KKE 1.1 Sasaran Strategis Pemda sebagai master BP4D/Bappelitbangda.';return 'Cakupan penilaian: T1 · KK3.1 untuk OPD umum.';}
function isPemdaStrategicSheet(sheetName){const n=String(sheetName||'').toUpperCase();return /KKE?\s*1\.1/.test(n)&&(/SASTRA/.test(n)||/PEMDA/.test(n));}
function assessmentSheetVisibleForOpd(sheetName,value){const n=String(sheetName||'').toUpperCase().replace(/\s+/g,' ');const allowed=assessmentAllowedTargets(value);if(/KK\s*3\.1/.test(n))return allowed.includes('T1');if(/KK\s*3\.2/.test(n))return allowed.includes('T2');if(/KK\s*3\.3/.test(n))return allowed.includes('T3');if(/KK\s*3\.4/.test(n))return allowed.includes('T4');if(isPemdaStrategicSheet(sheetName))return assessmentOrgProfile(value)==='BP4D';return true;}
function findBp4dMasterRow(){return (Array.isArray(rows)?rows:[]).find(r=>assessmentOrgProfile(r)==='BP4D')||null;}
function bp4dMasterWorkbookUrl(){const r=findBp4dMasterRow();return r?.kkPmData?.workbookUrl||r?.kkPmData?.workbook?.workbookUrl||r?.kkPmWorkbook?.workbookUrl||'';}

// ====== EVIDENCE STRUKTUR & PROSES — WORKBOOK MERGED 3.1–3.4 ======
let workbookEvidenceMaster=null;
let workbookEvidenceRow=null;
let workbookEvidenceFiles=[];
let workbookEvidenceNav={screen:'unsur',unsur:'',sub:'',groupId:''};
let workbookEvidenceSnapshotOverrides=null;
function workbookEvidenceSourceKey(target,subCode,paramId,grade){return [target,subCode,paramId,grade].map(value=>String(value??'')).join('|');}
function buildWorkbookEvidenceSnapshotOverrides(master){
  const overrides=new Map();
  (master?.targets||[]).forEach(target=>{
    const targetCode=String(target.code||'').toUpperCase();
    (target.parameters||[]).forEach(param=>{
      Object.entries(param.grades||{}).forEach(([grade,value])=>{
        const lines=Array.isArray(value?.evidenceDisarankan)?value.evidenceDisarankan.map(line=>String(line||'').trim()).filter(Boolean):[];
        if(!targetCode||!param.subCode||!param.paramId||!lines.length)return;
        overrides.set(workbookEvidenceSourceKey(targetCode,param.subCode,param.paramId,grade),{
          targetCode,sheet:String(target.sheet||targetCode),workbookRow:Number(value.workbookRow||0),lines
        });
      });
    });
  });
  return overrides;
}
function applyWorkbookEvidenceSnapshotOverrides(master){
  const overrides=workbookEvidenceSnapshotOverrides;
  if(!master||!overrides?.size)return master;
  const getOverride=(target,subCode,paramId,grade)=>overrides.get(workbookEvidenceSourceKey(target,subCode,paramId,grade));
  (master.targets||[]).forEach(target=>{
    const targetCode=String(target.code||'').toUpperCase();
    (target.parameters||[]).forEach(param=>{
      Object.entries(param.grades||{}).forEach(([grade,value])=>{
        const source=getOverride(targetCode,param.subCode,param.paramId,grade);
        if(!source)return;
        const lines=source.lines.slice();
        value.evidenceDisarankan=lines;
        value.evidenceSource=`Excel terbaru · ${source.sheet} · kolom L · baris ${source.workbookRow}`;
        value.workbookRow=source.workbookRow||value.workbookRow;
        if(Array.isArray(value.evidenceByTarget))value.evidenceByTarget=[{targetCode,targetLabel:`${targetCode} · ${source.sheet}`,workbookRow:source.workbookRow,lines:lines.slice()}];
      });
    });
  });
  // Keep merged target cards in sync, including parameter variants shared by multiple targets.
  // Existing evidence keys are deliberately preserved so previously uploaded files remain linked.
  (master.mergedEvidence?.groups||[]).forEach(group=>{
    const subCode=String(group.subCode||'');
    const paramId=String(group.parameterKey||'');
    (group.variants||[]).forEach(variant=>{
      const targets=(variant.targets||[variant.primaryTarget]).map(code=>String(code||'').toUpperCase()).filter(Boolean);
      const primary=String(variant.primaryTarget||targets[0]||'').toUpperCase();
      Object.entries(variant.grades||{}).forEach(([grade,value])=>{
        const evidenceByTarget=targets.map(targetCode=>{
          const source=getOverride(targetCode,subCode,paramId,grade);
          return source?{targetCode,targetLabel:`${targetCode} · ${source.sheet}`,workbookRow:source.workbookRow,lines:source.lines.slice()}:null;
        }).filter(Boolean);
        if(!evidenceByTarget.length)return;
        const selected=evidenceByTarget.find(item=>item.targetCode===primary)||evidenceByTarget[0];
        value.evidenceDisarankan=selected.lines.slice();
        value.evidenceByTarget=evidenceByTarget;
        value.workbookRow=selected.workbookRow||value.workbookRow;
        value.evidenceSource=evidenceByTarget.length>1
          ?`Excel terbaru · kolom L · ${evidenceByTarget.length} target sesuai cakupan`
          :`Excel terbaru · ${selected.targetLabel} · kolom L · baris ${selected.workbookRow}`;
      });
    });
  });
  master.evidenceSourceWorkbook=master.evidenceSourceWorkbook||'KK_PM_Evaluasi_SPIP_Pemda_RPJMD_2026_REVISI_SASARAN.xlsx';
  return master;
}
let workbookEvidenceMasterPromise=null;
let workbookLiveRefreshPromise=null;
let workbookLiveRefreshAt=0;
async function ensureWorkbookEvidenceMasterLoaded(forceRefresh=true){
  if(!workbookEvidenceMaster){
    // Dedupe concurrent opens of QA and Structure & Process; cache the 2.5MB asset.
    if(!workbookEvidenceMasterPromise)workbookEvidenceMasterPromise=fetch('/workbook-structure-process-master.json?v=20261104-kk31-34-perf-v1',{cache:'force-cache'})
      .then(r=>{if(!r.ok)throw new Error(`Master workbook gagal dimuat (HTTP ${r.status})`);return r.json();})
      .then(master=>{workbookEvidenceMaster=master;workbookEvidenceSnapshotOverrides=buildWorkbookEvidenceSnapshotOverrides(master);applyWorkbookEvidenceSnapshotOverrides(master);return master;})
      .catch(err=>{workbookEvidenceMasterPromise=null;throw err;});
    await workbookEvidenceMasterPromise;
  }
  if(!workbookEvidenceMaster?.mergedEvidence?.groups?.length)throw new Error('Master merged Evidence workbook tidak valid.');
  // An explicit live refresh runs in the background at most once every 15 min
  // per browser; Sheets 429/retries must never block the evidence form.
  if(forceRefresh&&Date.now()-workbookLiveRefreshAt>900000&&!workbookLiveRefreshPromise){
    workbookLiveRefreshAt=Date.now();
    workbookLiveRefreshPromise=refreshMasterFromGoogleSheet(workbookEvidenceMaster,'PM')
      .then(()=>{
        // The live PM source wins over the bundled historical column-L snapshot.
        qaApipEvidenceLocationMap=null;qaApipVariantTargetMap=null;
        if(qaApipCurrentRow){qaApipIndexEvidence(qaApipEvidenceFiles);if(!isEditingFormField()&&!qaApipSaveTimers.size)renderQaApipModal();}
        if(workbookEvidenceRow&&!isEditingFormField())wbRender();
      })
      .catch(()=>{}).finally(()=>{workbookLiveRefreshPromise=null;});
  }
  return workbookEvidenceMaster;
}
async function loadWorkbookEvidenceFiles(row){
  const epoch=authEpoch,year=currentYear;
  const res=await callServerWithRetry('getWorkbookEvidenceFiles',{opdId:row.id,year:currentYear},2);
  if(epoch!==authEpoch||year!==currentYear||String(row.id)!==String(workbookEvidenceRow?.id))return [];
  workbookEvidenceFiles=Array.isArray(res?.files)?res.files:[];
  return workbookEvidenceFiles;
}
// Keep the evidence list in sync while the durable Drive queue completes.
// Transient Drive failures are retried only by the durable server queue.
const wbDriveAutoRefreshTimers=new Map();
function wbScheduleDriveAutoRefresh(row, attempts=0,delay=10000){
  if(!row||attempts>=60)return; // up to 10 minutes, every 10 seconds
  const key=String(row.id);
  if(wbDriveAutoRefreshTimers.has(key))return;
  const timer=setTimeout(async()=>{
    wbDriveAutoRefreshTimers.delete(key);
    // Do not overwrite another OPD's evidence after this modal was closed/switches.
    if(String(workbookEvidenceRow?.id||'')!==key || !document.getElementById('editModal')?.classList.contains('active')) return;
    if(document.hidden||isEditingFormField()) { wbScheduleDriveAutoRefresh(row,attempts); return; }
    try{
      await loadWorkbookEvidenceFiles(row);
      if(!isEditModalOpen()||String(workbookEvidenceRow?.id)!==key)return;
      if(isEditingFormField()){wbScheduleDriveAutoRefresh(row,attempts);return;}
      wbRender();
      const currentRow=rows.find(r=>String(r.id)===key);
      if(currentRow)refreshWorkbookEvidenceCountsOnRow(currentRow);
      const stillPending=workbookEvidenceFiles.some(f=>['pending','retrying'].includes(String(f.syncStatus||'')));
      if(stillPending)wbScheduleDriveAutoRefresh(row,attempts+1);
    }catch(err){
      if(attempts<59)wbScheduleDriveAutoRefresh(row,attempts+1);
    }
  },delay+Math.random()*1500);
  wbDriveAutoRefreshTimers.set(key,timer);
}
function refreshWorkbookEvidenceCountsOnRow(row){
  if(!row)return;
  const files=(Array.isArray(workbookEvidenceFiles)?workbookEvidenceFiles:[]).filter(isUploadedDocumentRecord);
  const summary=row.workbookEvidenceSummary||{};
  summary.totalFiles=files.length;
  summary.evidenceGroups=new Set(files.map(f=>String(f.evidenceKey||'')).filter(Boolean)).size;
  summary.verifiedFiles=files.filter(f=>normalizeVerification(f).status==='diterima').length;
  summary.reviewedFiles=files.filter(f=>['diterima','diterima_catatan','dikembalikan'].includes(normalizeVerification(f).status)).length;
  summary.withNotesFiles=files.filter(f=>normalizeVerification(f).status==='diterima_catatan').length;
  summary.returnedFiles=files.filter(f=>normalizeVerification(f).status==='dikembalikan').length;
  summary.syncedFiles=files.filter(f=>f.syncStatus==='done').length;
  row.workbookEvidenceSummary=summary;
  render();
  updateKpisLocal();
}
function wbGroups(){const raw=workbookEvidenceMaster?.mergedEvidence?.groups||[];const allowed=new Set(assessmentAllowedTargets(workbookEvidenceRow||''));return raw.map(g=>{const variants=(g.variants||[]).filter(v=>(v.targets||[v.primaryTarget]).some(t=>allowed.has(String(t||'').toUpperCase())));const evidenceKeys=[...new Set(variants.map(v=>v.variantKey).filter(Boolean))];return {...g,variants,evidenceKeys,targets:variants.flatMap(v=>v.targets||[v.primaryTarget]).filter((v,i,a)=>v&&a.indexOf(v)===i),variantCount:variants.length};}).filter(g=>g.variants.length);}
function wbGroupById(id){return wbGroups().find(g=>g.groupId===id)||null;}
function wbFilesForKey(key){return workbookEvidenceFiles.filter(f=>isUploadedDocumentRecord(f)&&String(f.evidenceKey||'')===String(key));}
function wbSummaryForGroups(groups){
  const keys=new Set(groups.flatMap(g=>g.evidenceKeys||[]));
  const files=workbookEvidenceFiles.filter(f=>isUploadedDocumentRecord(f)&&keys.has(String(f.evidenceKey||'')));
  const verified=files.filter(f=>f.verificationStatus==='diterima').length;
  const reviewed=files.filter(f=>['diterima','diterima_catatan','dikembalikan'].includes(normalizeVerification(f).status)).length;
  return {files:files.length,verified:reviewed,groups:groups.filter(g=>files.some(f=>(g.evidenceKeys||[]).includes(String(f.evidenceKey||'')))).length};
}
function wbTargetsForGroup(g){
  return (g?.variants||[]).flatMap(v=>v.targetLabels||[]).filter(Boolean);
}
function wbGradeEntries(v){return Object.values(v?.grades||{}).sort((a,b)=>({A:1,B:2,C:3,D:4,E:5}[a.grade]-({A:1,B:2,C:3,D:4,E:5}[b.grade])));}
const wbUploadProgressByKey=new Map();
function wbUploadProgressMarkup(key){
  const st=wbUploadProgressByKey.get(String(key));
  const total=Math.max(0,Number(st?.total)||0),completed=Math.max(0,Number(st?.completed)||0);
  const percent=total?Math.max(0,Math.min(100,Math.round(completed/total*100))):0;
  return `<div class="wb-upload-progress" data-wb-upload-progress="${escapeHtml(String(key))}" ${st?'':'hidden'}><div class="wb-upload-progress-meta"><span data-wb-progress-count>${st?`${completed}/${total} file diproses`:'0/0 file diproses'}</span><b data-wb-progress-percent>${percent}%</b></div><div class="wb-upload-progress-track" role="progressbar" aria-label="Progres upload evidence" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span data-wb-progress-fill style="width:${percent}%"></span></div><small data-wb-progress-message>${escapeHtml(st?.message||'')}</small></div>`;
}
function wbUpdateUploadProgress(key,state){
  const stableKey=String(key);const old=wbUploadProgressByKey.get(stableKey)||{};const next={...old,...state};
  next.total=Math.max(0,Number(next.total)||0);next.completed=Math.max(0,Number(next.completed)||0);
  next.percent=next.total?Math.max(0,Math.min(100,Math.round(next.completed/next.total*100))):0;
  wbUploadProgressByKey.set(stableKey,next);
  const root=Array.from(document.querySelectorAll('[data-wb-upload-progress]')).find(el=>el.dataset.wbUploadProgress===stableKey);
  if(root){root.hidden=false;const count=root.querySelector('[data-wb-progress-count]');const percent=root.querySelector('[data-wb-progress-percent]');const fill=root.querySelector('[data-wb-progress-fill]');const track=root.querySelector('[role=progressbar]');const message=root.querySelector('[data-wb-progress-message]');if(count)count.textContent=`${next.completed}/${next.total} file diproses`+(Number(next.failed)?` · ${next.failed} gagal`:'' );if(percent)percent.textContent=`${next.percent}%`;if(fill)fill.style.width=`${next.percent}%`;if(track)track.setAttribute('aria-valuenow',String(next.percent));if(message)message.textContent=next.message||'';}
  const statusEl=Array.from(document.querySelectorAll('[data-wb-upload-status]')).find(el=>el.dataset.wbUploadStatus===stableKey);
  if(statusEl&&next.message){statusEl.textContent=next.message;statusEl.className='wb-upload-status '+(next.error?'error':(next.finished&&Number(next.failed)===0?'success':''));}
}
function wbEvidenceFileHtml(file){
  const url=file?.url||'';
  const name=escapeHtml(file?.fileName||'Evidence');
  const syncStatus=file?.syncStatus==='done'?'Tersimpan & terverifikasi di Google Drive':file?.syncStatus==='retrying'?'Google Drive sedang diproses otomatis tanpa klik ulang':'Menunggu pengiriman otomatis ke Google Drive';
  const status=normalizeVerification(file).status;
  const statusClass=verificationStatusClass(status);
  const score=getVerificationScore(file);
  const syncError=String(file?.syncError||'').trim();
  const syncErrorHtml=file?.syncStatus!=='done'&&syncError?`<div class="wb-drive-error" role="status"><b>Alasan Google Drive:</b> ${escapeHtml(syncError)}</div>`:'';
  const uploadId=escapeHtml(file.uploadId||'');
  const opdId=escapeHtml(workbookEvidenceRow?.id||'');
  const previewButton=file?.uploadId?`<button type="button" class="wb-action-preview evidence-preview-btn" data-opd-id="${opdId}" data-upload-id="${uploadId}" data-file-name="${name}" data-file-type="${escapeHtml(file.fileType||'application/octet-stream')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-eye"/></svg> Pratinjau</button>`:'';
  const workflowButton=file?.uploadId?`<button type="button" class="evidence-workflow-btn wb-action-preview" data-opd-id="${opdId}" data-upload-id="${uploadId}" data-file-name="${name}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Alur Verifikasi</button>`:'';
  const retryButton=driveRetryButton(file,{type:'workbook_evidence',opdId:workbookEvidenceRow?.id});
  const role=String(currentUser?.role||'');
  const canDirectVerify=['admin','auditor','ppupd','irban'].includes(role);
  // OPD operators may delete their own scoped evidence and replace it only
  // after Inspektorat returns it. Server-side role and OPD-scope checks remain authoritative.
  const canManageEvidence=['admin','auditor','ppupd','opd'].includes(role);
  const replaceControl=status==='dikembalikan'&&canManageEvidence?`<button type="button" class="wb-action-replace" data-wb-action="replace" data-upload-id="${uploadId}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Ganti File</button><input type="file" hidden data-wb-replace-input="1" data-upload-id="${uploadId}" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.jpg,.jpeg,.png,.webp">`:'';
  const verificationPanel=canDirectVerify?`<details class="wb-verification"><summary><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Penjaminan / Verifikasi Inspektorat</summary><div class="wb-verification-grid">
      <label>Hasil Verifikasi<select class="wb-verify-status is-${statusClass}" data-wb-ver-status="${uploadId}">${verificationStatusOptions(status)}</select></label>
      <label>Nama Pemeriksa<input type="text" maxlength="100" data-wb-ver-examiner="${uploadId}" value="${escapeHtml(file.verificationExaminer||'')}" placeholder="Ketik nama pemeriksa"></label>
      <label class="wb-verification-note-label">Catatan Pemeriksa<textarea maxlength="2000" data-wb-ver-note="${uploadId}" placeholder="Catatan, alasan pengembalian, atau koreksi yang perlu ditindaklanjuti">${escapeHtml(file.verificationNote||'')}</textarea></label>
      <button type="button" class="wb-action-save" data-wb-action="verify" data-upload-id="${uploadId}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-save"/></svg> Simpan Verifikasi</button>
    </div></details>`:`<div class="wb-verification-readonly">${workflowButton}<span>${escapeHtml(verificationStatusLabel(status))}</span></div>`;
  return `<div class="wb-evidence-file is-${statusClass}" data-wb-file-id="${uploadId}">
    <div class="wb-evidence-file-main">
      <span class="wb-evidence-file-name">${name}</span>
      <div class="wb-evidence-file-badges"><span class="wb-sync-pill ${file?.syncStatus==='done'?'is-synced':file?.syncStatus==='retrying'?'is-retry':'is-pending'}">${escapeHtml(syncStatus)}</span><span class="wb-verification-pill" data-wb-status-pill>${escapeHtml(verificationStatusLabel(status))}</span><span class="wb-score-badge" data-wb-score>Skor ${score}%</span></div>
    </div>
    <div class="wb-verification-meter" role="progressbar" aria-label="Skor verifikasi dokumen" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${score}"><span data-wb-score-fill style="width:${score}%"></span></div>
    ${syncErrorHtml}${evidencePeriodLabel(file)}
    <div class="wb-evidence-file-actions">${previewButton}${canDirectVerify?workflowButton:''}${replaceControl}${retryButton}${canManageEvidence?`<button type="button" class="wb-action-delete" data-wb-action="delete" data-upload-id="${uploadId}" aria-label="Hapus file evidence" title="Hapus file evidence"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-trash"/></svg> Hapus File</button>`:''}</div>
    ${verificationPanel}
  </div>`;
}

function updateWorkbookVerificationPreview(select){
  const card=select?.closest('.wb-evidence-file');
  if(!card)return;
  const status=select.value||'';
  const statusClass=verificationStatusClass(status);
  const score=verificationScoreFromStatus(status);
  card.classList.remove('is-pending','is-diterima','is-diterima_catatan','is-dikembalikan');
  card.classList.add(`is-${statusClass}`);
  select.classList.remove('is-pending','is-diterima','is-diterima_catatan','is-dikembalikan');
  select.classList.add(`is-${statusClass}`);
  const label=card.querySelector('[data-wb-status-pill]');
  const scoreLabel=card.querySelector('[data-wb-score]');
  const fill=card.querySelector('[data-wb-score-fill]');
  const meter=card.querySelector('.wb-verification-meter');
  if(label)label.textContent=verificationStatusLabel(status);
  if(scoreLabel)scoreLabel.textContent=`Skor ${score}%`;
  if(fill)fill.style.width=`${score}%`;
  if(meter)meter.setAttribute('aria-valuenow',String(score));
}
function wbGradeCardHtml(group,variant,g){
  const files=wbFilesForKey(variant.variantKey).filter(f=>String(f.grade||'')===String(g.grade));
  const evidence=(Array.isArray(g.evidenceDisarankan)?g.evidenceDisarankan:[]);
  const targetLabel=(variant.targetLabels||[]).join(', ');
  const progressKey=`${variant.variantKey}-${g.grade}`;
  return `<div class="wb-grade-card"><div class="wb-grade-head"><span class="kk-pm-grade-pill grade-${g.grade}">${g.grade}</span><b>Level ${g.level}</b><span>${escapeHtml(g.stage||'')}</span><em>${escapeHtml(targetLabel)}</em></div><div class="wb-grade-grid"><div><b>Kriteria</b><p>${escapeHtml(g.kriteria||'')}</p></div><div><b>Penjelasan</b><p>${escapeHtml(g.penjelasan||'')}</p></div><div><b>Cara Pengujian</b><p>${escapeHtml(g.caraPengujian||'')}</p></div><div><b>Evidence yang Disarankan</b>${Array.isArray(g.evidenceByTarget)&&g.evidenceByTarget.length>1?g.evidenceByTarget.map(src=>`<section class="wb-evidence-suggestion-target"><strong>${escapeHtml(src.targetLabel)}</strong>${src.lines?.length?`<ul>${src.lines.map(x=>`<li>${escapeHtml(x)}</li>`).join('')}</ul>`:'<p class="muted">Tidak ada rekomendasi pada baris sumber.</p>'}</section>`).join(''):evidence.length?`<ul>${evidence.map(x=>`<li>${escapeHtml(x)}</li>`).join('')}</ul>`:'<p class="muted">Tidak ada daftar evidence eksplisit pada sheet sumber; gunakan dokumen yang membuktikan kriteria.</p>'}</div></div><div class="wb-upload-row">${evidencePeriodControl()}<input type="file" multiple data-wb-file="1" data-evidence-key="${escapeHtml(variant.variantKey)}" data-target="${escapeHtml(variant.primaryTarget||'T1')}" data-sub="${escapeHtml(group.subCode)}" data-param="${escapeHtml(group.parameterKey)}" data-grade="${escapeHtml(g.grade)}" accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.jpg,.jpeg,.png,.webp"><span>Maks. 10 MB/file · total 10 MB per sesi pilihan; upload berurutan</span></div>${wbUploadProgressMarkup(progressKey)}<div class="wb-upload-status" data-wb-upload-status="${escapeHtml(progressKey)}"></div><div class="wb-files-list">${files.length?files.map(wbEvidenceFileHtml).join(''):'<div class="muted">Belum ada evidence pada grade ini.</div>'}</div></div>`;
}
function wbVariantHtml(group,variant){
  const vGrades=wbGradeEntries(variant); const shared=variant.shared?'Identik di '+(variant.targetLabels||[]).join(', '):'Berbeda per target';
  return `<details class="wb-variant" open><summary><div><strong>${escapeHtml(variant.uraianParameter||group.parameterKey)}</strong><small>${escapeHtml(shared)} · ${escapeHtml(variant.targetLabels?.join(' · ')||variant.primaryTarget||'')}</small></div><span>${escapeHtml(variant.variantKey)}</span></summary><div class="wb-variant-body"><div class="wb-param-ident"><span><b>Kode</b> ${escapeHtml(group.subCode)}</span><span><b>Subunsur</b> ${escapeHtml(group.subunsur)}</span><span><b>No</b> ${escapeHtml(String(group.parameterNo))}</span><span><b>Kode Parameter</b> ${escapeHtml(variant.kodeParameter||'')}</span><span><b>MRI</b> ${escapeHtml(variant.mri||'-')}</span><span><b>IEPK</b> ${escapeHtml(variant.iepk||'-')}</span><span><b>Evidence Key</b> ${escapeHtml(variant.variantKey)}</span></div>${vGrades.map(g=>wbGradeCardHtml(group,variant,g)).join('')}</div></details>`;
}
function wbRenderUnsur(){
  const info=SPIP_UNSUR_INFO; const groups=wbGroups().filter(g=>String(g.subCode).split('.')[0]===workbookEvidenceNav.unsur);
  return `<div class="wb-nav-head"><button data-wb-nav="root">← Semua Unsur</button><div><span class="kk-pm-kicker">UNSUR ${escapeHtml(workbookEvidenceNav.unsur)}</span><h4>${escapeHtml(info[workbookEvidenceNav.unsur]?.title||'')}</h4><p>${escapeHtml(info[workbookEvidenceNav.unsur]?.subtitle||'')}</p></div></div><div class="wb-sub-grid">${[...new Set(groups.map(g=>g.subCode))].sort(compareSpipCode).map(sc=>{const gs=groups.filter(g=>g.subCode===sc);const ss=wbSummaryForGroups(gs);return `<button type="button" class="wb-sub-card" data-wb-nav="sub" data-wb-sub="${escapeHtml(sc)}"><b>${escapeHtml(sc)}</b><strong>${escapeHtml(gs[0]?.subunsur||sc)}</strong><span>${gs.length} grup parameter · ${ss.files} file · ${ss.verified} terverifikasi</span>→</button>`;}).join('')}</div>`;
}
function wbRenderRoot(){
  const groups=wbGroups();
  return `<div class="wb-root-head"><div><div class="kk-pm-kicker">WORKBOOK SINGLE SOURCE OF TRUTH</div><h4>Evidence Struktur dan Proses</h4><p>55 grup parameter gabungan dari KK3.1–KK3.4. Item identik digabung; item berbeda diberi label T1–T4. Upload hanya dilakukan di sini dan otomatis ditarik ke KK PM SPIP. Bobot skor: Diterima 100%, Diterima dengan Catatan 75%, Dikembalikan 0%.</p></div><div class="wb-root-stat"><b>${workbookEvidenceFiles.filter(isUploadedDocumentRecord).length}</b><span>file diunggah</span><small>${workbookEvidenceFiles.filter(f=>isUploadedDocumentRecord(f)&&['diterima','diterima_catatan','dikembalikan'].includes(normalizeVerification(f).status)).length} sudah diverifikasi</small></div></div><div class="wb-unsur-grid">${Object.values(SPIP_UNSUR_INFO).map(info=>{const gs=groups.filter(g=>String(g.subCode).split('.')[0]===info.code);const ss=wbSummaryForGroups(gs);return `<button type="button" class="wb-unsur-card" data-wb-nav="unsur" data-wb-unsur="${info.code}"><span>${info.icon}</span><b>UNSUR ${info.code}</b><strong>${escapeHtml(info.title)}</strong><small>${gs.length} grup · ${ss.files} file · ${ss.verified} terverifikasi</small></button>`;}).join('')}</div>`;
}
function wbRenderSub(){
  const groups=wbGroups().filter(g=>g.subCode===workbookEvidenceNav.sub);
  const info=SPIP_UNSUR_INFO[workbookEvidenceNav.unsur]||{};
  return `<div class="wb-nav-head"><button data-wb-nav="back-unsur">← ${escapeHtml(info.title||'Kembali')}</button><div><span class="kk-pm-kicker">SUB-UNSUR ${escapeHtml(workbookEvidenceNav.sub)}</span><h4>${escapeHtml(groups[0]?.subunsur||'')}</h4><p>${groups.length} grup parameter workbook pada Sub-Unsur ini.</p></div></div><div class="wb-param-list">${groups.map(g=>{const ss=wbSummaryForGroups([g]);return `<button type="button" class="wb-param-card" data-wb-nav="group" data-wb-group="${escapeHtml(g.groupId)}"><span>${escapeHtml(g.parameterKey)}</span><strong>${escapeHtml(g.parameterNo+' · '+g.subunsur)}</strong><small>${g.variantCount>1?'T1–T4 berbeda':'T1–T4 identik'} · ${g.variantCount} variant · ${ss.files} file</small>→</button>`;}).join('')}</div>`;
}
function wbRenderGroup(){
  const group=wbGroupById(workbookEvidenceNav.groupId); if(!group)return '<div class="muted">Parameter tidak ditemukan.</div>';
  const ss=wbSummaryForGroups([group]);
  return `<div class="wb-nav-head"><button data-wb-nav="back-sub">← Kembali ke ${escapeHtml(group.subCode)}</button><div><span class="kk-pm-kicker">${escapeHtml(group.groupId)}</span><h4>${escapeHtml(group.parameterKey)} · ${escapeHtml(group.subunsur)}</h4><p>${group.sharedAcrossTargets?'Parameter identik lintas T1–T4; evidence disimpan satu kali.':'Parameter berbeda lintas target; setiap variant mempertahankan label T1–T4 dan evidence key masing-masing.'}</p></div><div class="wb-group-stat"><b>${ss.files}</b> file<br><small>${ss.verified} terverifikasi</small></div></div><div class="wb-variants">${group.variants.map(v=>wbVariantHtml(group,v)).join('')}</div>`;
}
function wbRender(){
  const c=document.getElementById('subunsurContainer'); if(!c)return;
  if(workbookEvidenceNav.screen==='unsur')c.innerHTML=wbRenderRoot();
  else if(workbookEvidenceNav.screen==='sub')c.innerHTML=wbRenderUnsur();
  else if(workbookEvidenceNav.screen==='param')c.innerHTML=wbRenderSub();
  else c.innerHTML=wbRenderGroup();
}
async function openWorkbookEvidenceModal(id){
  let row=rows.find(r=>String(r.id)===String(id)); if(!row)return;
  // Authenticated detail requests below are authoritative; a full getData roundtrip
  // here duplicated dashboard loading and held the modal closed for seconds.
  workbookEvidenceRow=row; workbookEvidenceNav={screen:'unsur',unsur:'',sub:'',groupId:''};
  const modal=document.getElementById('editModal'); if(!modal)return;
  modal.dataset.mode='workbook'; modal.classList.add('active');
  document.getElementById('modalOpdName').textContent=`${row.opd||'Tanpa Nama'} · Tahun ${currentYear}`;
  document.getElementById('modalSave').style.display='none'; document.getElementById('modalCancel').textContent='Tutup';
  const status=document.getElementById('modalSaveStatus');status.style.display='block';status.style.color='var(--text-secondary)';
  let loadedTasks=0;
  const showLoadProgress=(message,completed)=>{
    const percent=completed*50;const circumference=2*Math.PI*19;
    status.innerHTML=`<div class="wb-loading-shell"><div class="wb-loading-symbol"><svg viewBox="0 0 48 48" width="48" height="48" aria-hidden="true"><circle cx="24" cy="24" r="19" class="wb-loading-ring-bg"/><circle cx="24" cy="24" r="19" class="wb-loading-ring-value" stroke-dasharray="${circumference}" stroke-dashoffset="${circumference*(100-percent)/100}"/><path d="M18 24h12M24 18v12" class="wb-loading-ring-mark"/></svg></div><div class="wb-loading-body"><div class="wb-loading-label"><strong>${escapeHtml(message)}</strong><b>${percent}%</b></div><div class="wb-loading-track" role="progressbar" aria-label="Progres memuat evidence" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></div><small>${completed}/2 tahap data selesai · master workbook dan daftar evidence</small></div></div>`;
  };
  showLoadProgress('Menyiapkan master workbook dan evidence',0);
  const markLoaded=label=>{loadedTasks++;showLoadProgress(label,loadedTasks);};
  try{
    await Promise.all([ensureWorkbookEvidenceMasterLoaded().then(()=>markLoaded('Master workbook siap')),loadWorkbookEvidenceFiles(row).then(()=>markLoaded('Daftar evidence siap'))]);
    // Modal may have been closed/switched while the request was awaiting data.
    if(workbookEvidenceRow?.id!==row.id||!modal.classList.contains('active'))return;
    wbRender();status.style.display='none';
  }catch(err){status.style.display='block';status.style.color='#dc2626';status.textContent='Gagal memuat workbook: '+(err.message||err);}
}
async function wbUploadSelected(input){
  if(!workbookEvidenceRow||!input||input.dataset.uploading==='1')return;
  const uploadOwner=authEpoch;const uploadRow=workbookEvidenceRow;const uploadYear=currentYear;const validThroughYear=input.closest('.wb-upload-row')?.querySelector('[data-valid-through]')?.value||String(uploadYear);
  const files=Array.from(input.files||[]); if(!files.length)return;
  const progressKey=`${input.dataset.evidenceKey}-${input.dataset.grade}`;
  let success=0,failed=0,pending=0,completed=0;const failedFiles=[],pendingIssues=[];
  try{
    validateSelectedUploadFiles(files,'evidence workbook');
    input.dataset.uploading='1';input.disabled=true;
    wbUpdateUploadProgress(progressKey,{total:files.length,completed:0,success:0,failed:0,pending:0,message:`Menyiapkan ${files.length} file · batas 10 MB per file`,finished:false,error:false});
    for(let i=0;i<files.length;i++){
      if(uploadOwner!==authEpoch||!currentUser)throw new Error('Sesi berubah. Pilih kembali file yang belum terkirim dari akun pengunggah.');
      const file=files[i];
      wbUpdateUploadProgress(progressKey,{total:files.length,completed,success,failed,pending,message:`Mengunggah ${i+1}/${files.length}: ${file.name}`,finished:false,error:false});
      const uploadId=crypto.randomUUID();
      const pendingRecord={type:'workbook_evidence',uploadId,opdId:uploadRow.id,opdName:uploadRow.opd||'OPD',year:uploadYear,validThroughYear,evidenceKey:input.dataset.evidenceKey,targetCode:input.dataset.target,subCode:input.dataset.sub,paramId:input.dataset.param,grade:input.dataset.grade,level:String(({A:5,B:4,C:3,D:2,E:1})[input.dataset.grade]||0),file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};
      pendingUploadFiles.set(uploadId,file);
      const payload={__binaryFile:file,opdId:uploadRow.id,opdName:uploadRow.opd||'OPD',year:uploadYear,validThroughYear,sourceModel:'workbook',evidenceKey:input.dataset.evidenceKey,targetCode:input.dataset.target,subunsur:input.dataset.sub,paramId:input.dataset.param,grade:input.dataset.grade,level:String(({A:5,B:4,C:3,D:2,E:1})[input.dataset.grade]||0),fileName:file.name,fileType:file.type||'application/octet-stream',uploadId};
      try{
        await persistUploadBeforeSend(pendingRecord);
        const result=await callServerWithRetry('uploadFile',payload,3);
        if(result?.r2Saved && result?.r2Key){
          const driveDone=result?.syncStatus==='done' && !!(result?.gdriveId||result?.googleDriveId);
          if(driveDone) success++;
          else {pending++;pendingIssues.push(`${file.name}: File diterima R2; verifikasi Google Drive berjalan otomatis.`);}
          // R2 acknowledged the object; only the server-side D1 outbox/Queue
          // retains responsibility for the mandatory Google Drive replica.
          pendingUploadFiles.delete(uploadId);
          await deletePendingUploadFromIndexedDB(uploadId);
        }else{
          pending++;
          pendingIssues.push(`${file.name}: R2 belum mengonfirmasi penyimpanan; upload akan dicoba ulang otomatis.`);
          pendingRecord.r2Key=null;
          pendingRecord.nextRetryAt=Date.now()+5000;
          await savePendingUploadToIndexedDB(pendingRecord);
        }
      }catch(err){pendingRecord.lastError=err?.message||String(err);pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);failed++;failedFiles.push(`${file.name}: ${err.message||err}`);}
      completed=i+1;
      const tail=failed?` · ${failed} gagal`:'';
      const latestError=failedFiles.length?` · Terakhir gagal: ${failedFiles[failedFiles.length-1]}`:'';
      const latestDriveError=pendingIssues.length?` · Drive: ${pendingIssues[pendingIssues.length-1]}`:'';
      wbUpdateUploadProgress(progressKey,{total:files.length,completed,success,failed,pending,message:`${completed}/${files.length} diproses · ${success} berhasil${pending?`, ${pending} BELUM masuk Google Drive`:''}${tail}${latestError}${latestDriveError}`,finished:completed===files.length,error:failed>0||pending>0});
    }
    input.value='';
    try{if(workbookEvidenceRow?.id===uploadRow.id)await loadWorkbookEvidenceFiles(uploadRow);}catch(err){wbUpdateUploadProgress(progressKey,{total:files.length,completed,success,failed,pending,message:`Upload selesai, tetapi daftar file gagal dimuat ulang: ${err.message||err}`,finished:true,error:true});}
    if(workbookEvidenceRow?.id===uploadRow.id)wbRender();
    const row=rows.find(r=>String(r.id)===String(uploadRow.id));if(row)refreshWorkbookEvidenceCountsOnRow(row);
    const finalMessage=`Upload diterima R2: ${success} sudah terverifikasi di Google Drive${pending?`, ${pending} sedang diproses otomatis menuju Google Drive`:''}${failed?`, ${failed} belum diterima dan akan dicoba ulang otomatis`:''}.`;
    wbUpdateUploadProgress(progressKey,{total:files.length,completed:files.length,success,failed,pending,message:finalMessage,finished:true,error:failed>0});
    if(pending)wbScheduleDriveAutoRefresh(uploadRow);
    if(failed){
      const errorDetail=failedFiles.length?'\n\nRincian file gagal:\n'+failedFiles.slice(0,5).join('\n')+(failedFiles.length>5?'\n…dan file gagal lainnya.':''):'';
      showWarning(`Sebagian file gagal dikirim ke penyimpanan. ${finalMessage}${errorDetail}`);
    }
  }catch(err){
    input.value='';wbUpdateUploadProgress(progressKey,{total:files.length,completed,success,failed:failed+1,pending,message:err.message||String(err),finished:true,error:true});
    showWarning(`Upload tidak dapat dimulai: ${err.message||err}`);
  }finally{input.disabled=false;delete input.dataset.uploading;}
}
async function wbReplaceEvidenceSelected(input){
  if(!workbookEvidenceRow||!input||input.dataset.replacing==='1')return;
  const file=input.files?.[0];input.value='';if(!file)return;
  if(Number(file.size||0)>MAX_FILE_UPLOAD_BYTES){showWarning(`File ${file.name} melebihi batas 10 MB per file.`);return;}
  const card=input.closest('.wb-evidence-file');const uploadId=String(input.dataset.uploadId||card?.dataset.wbFileId||'');
  if(!uploadId){showWarning('Identitas file yang akan diganti tidak ditemukan.');return;}
  const button=card?.querySelector('[data-wb-action="replace"]');
  try{
    input.dataset.replacing='1';if(button){button.disabled=true;button.textContent='Mengganti file…';}
    const result=await callServerWithRetry('replaceWorkbookEvidenceFile',{__binaryFile:file,opdId:workbookEvidenceRow.id,year:currentYear,uploadId,fileName:file.name,fileType:file.type||'application/octet-stream'},3);
    const row=rows.find(r=>String(r.id)===String(workbookEvidenceRow.id));if(row&&result?.structureProcessBreakdown?.source==='verified_evidence_only'){row.structureProcessBreakdown=result.structureProcessBreakdown;row.nilaiStrukturProses=Number(result.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;row.strukturProsesStatus=result.strukturProsesStatus||row.strukturProsesStatus;}
    await loadWorkbookEvidenceFiles(workbookEvidenceRow);wbRender();if(row)refreshWorkbookEvidenceCountsOnRow(row);
    showWarning(result?.status==='success'?'File berhasil diganti pada tautan yang sama. Salinan R2/Google Drive diperbarui tanpa menambah record baru; status verifikasi direset agar Inspektorat memeriksa file pengganti.':'File pengganti sudah diproses. Periksa status sinkronisasi.');
  }catch(err){
    showWarning(`File belum berhasil diganti: ${err.message||err}`);
  }finally{delete input.dataset.replacing;if(button){button.disabled=false;setUiLabel(button,'refresh','Ganti File');}}
}

async function wbVerify(uploadId){
  const st=document.querySelector(`[data-wb-ver-status="${CSS.escape(uploadId)}"]`);const ex=document.querySelector(`[data-wb-ver-examiner="${CSS.escape(uploadId)}"]`);const note=document.querySelector(`[data-wb-ver-note="${CSS.escape(uploadId)}"]`);if(!st||!ex||!note)return;
  try{
    const result=await callServerWithRetry('saveWorkbookEvidenceVerification',{opdId:workbookEvidenceRow.id,year:currentYear,uploadId,verificationStatus:st.value,verificationExaminer:ex.value.trim(),verificationNote:note.value.trim()},3);
    const row=rows.find(r=>String(r.id)===String(workbookEvidenceRow.id));
    if(row&&result?.structureProcessBreakdown?.source==='verified_evidence_only'){row.structureProcessBreakdown=result.structureProcessBreakdown;row.nilaiStrukturProses=Number(result.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;row.strukturProsesStatus=result.strukturProsesStatus||row.strukturProsesStatus;}
    await loadWorkbookEvidenceFiles(workbookEvidenceRow);wbRender();if(row)refreshWorkbookEvidenceCountsOnRow(row);
  }catch(err){alert('Gagal menyimpan verifikasi: '+(err.message||err));}
}
async function wbRetry(uploadId){await loadWorkbookEvidenceFiles(workbookEvidenceRow);wbRender();return {queued:true,automatic:true};}
async function wbDelete(uploadId){
  if(!confirm('Hapus evidence ini? File R2/Google Drive dan tautan di KK PM akan dihapus.'))return;
  try{
    const result=await callServerWithRetry('deleteWorkbookEvidence',{opdId:workbookEvidenceRow.id,year:currentYear,uploadId},3);
    const row=rows.find(r=>String(r.id)===String(workbookEvidenceRow.id));
    if(row&&result?.structureProcessBreakdown?.source==='verified_evidence_only'){row.structureProcessBreakdown=result.structureProcessBreakdown;row.nilaiStrukturProses=Number(result.nilaiStrukturProses)||0;row.sa=row.nilaiStrukturProses;row.strukturProsesStatus=result.strukturProsesStatus||row.strukturProsesStatus;}
    await loadWorkbookEvidenceFiles(workbookEvidenceRow);wbRender();if(row)refreshWorkbookEvidenceCountsOnRow(row);
  }catch(err){alert('Gagal menghapus evidence: '+(err.message||err));}
}
document.addEventListener('click',e=>{
  const nav=e.target.closest('#subunsurContainer [data-wb-nav]');
  if(nav){
    const kind=nav.dataset.wbNav;
    if(kind==='unsur'){workbookEvidenceNav.screen='sub';workbookEvidenceNav.unsur=nav.dataset.wbUnsur;}
    else if(kind==='root'){workbookEvidenceNav={screen:'unsur',unsur:'',sub:'',groupId:''};}
    else if(kind==='back-unsur'){workbookEvidenceNav.screen='sub';}
    else if(kind==='sub'){workbookEvidenceNav.screen='param';workbookEvidenceNav.sub=nav.dataset.wbSub;}
    else if(kind==='back-sub'){workbookEvidenceNav.screen='param';workbookEvidenceNav.groupId='';}
    else if(kind==='group'){workbookEvidenceNav.screen='group';workbookEvidenceNav.groupId=nav.dataset.wbGroup;}
    wbRender(); return;
  }
  const action=e.target.closest('#subunsurContainer [data-wb-action]');
  if(action){const uploadId=action.dataset.uploadId;if(action.dataset.wbAction==='verify')wbVerify(uploadId);else if(action.dataset.wbAction==='delete')wbDelete(uploadId);else if(action.dataset.wbAction==='replace'){const card=action.closest('.wb-evidence-file');const picker=card?.querySelector('[data-wb-replace-input]');if(picker)picker.click();}}
});
document.addEventListener('change',e=>{const statusSelect=e.target.closest('#subunsurContainer [data-wb-ver-status]');if(statusSelect){updateWorkbookVerificationPreview(statusSelect);return;}const replacement=e.target.closest('#subunsurContainer [data-wb-replace-input]');if(replacement){wbReplaceEvidenceSelected(replacement);return;}const input=e.target.closest('#subunsurContainer [data-wb-file]');if(input)wbUploadSelected(input).catch(err=>showWarning(err.message||err));});

// ====== MODAL CLOSE EDIT ======
document.getElementById('modalClose').addEventListener('click', closeEditModal);
document.getElementById('modalCancel').addEventListener('click', closeEditModal);
function closeEditModal() {
  const modal=document.getElementById('editModal');
  const workbookMode=modal?.dataset.mode==='workbook';
  if (!workbookMode && isEditModalOpen()) writeModalDraftNow();
  clearTimeout(modalAutosaveTimer);
  modalAutosaveTimer=null;
  modal?.classList.remove('active');
  if(modal)delete modal.dataset.mode;
  const save=document.getElementById('modalSave'); if(save)save.style.display='';
  const cancel=document.getElementById('modalCancel'); if(cancel)cancel.textContent='Batal';
  editingRowId = null;
  editingSubunsurSnapshot = null;
  workbookEvidenceRow=null;
  workbookEvidenceFiles=[];
}

// ====== AKSES LANGSUNG VIA PORTAL ======
const urlParams = new URLSearchParams(window.location.search);
// Portal links use bootstrapAuth above; no unauthenticated parallel initialization.
// ====== SINKRONISASI OTOMATIS ======
// Realtime is the primary update path. Polling is only a recovery fallback
// while the socket is disconnected; avoid reloading every dashboard every
// 20 seconds when realtime is healthy (reduces D1/API/UI pressure).
setInterval(async function() {
  const realtimeHealthy = typeof WebSocket !== 'undefined' &&
    realtimeSocket && realtimeSocket.readyState === WebSocket.OPEN;
  if (!currentUser || !appInitializedAfterAuth || document.hidden || realtimeHealthy) return;
  if (!dashboardBusy() && !realtimeBusy) {
    const activeElement = document.activeElement;
    if (activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeElement.tagName)) return;
    try { await loadData({background:true,throwOnError:true}); }
    catch (error) { console.warn('Polling pemulihan dashboard tertunda:', error?.message || error); }
  }
}, 45000 + Math.floor(Math.random()*5000));

// ============================================================
// GOOGLE SPREADSHEET KERTAS KERJA — 1 FILE PER OPD
// ============================================================
let sheetLinksEditingRowId = null;
function sheetLinksEsc(v){
  return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function sheetLinksGetWorkbook(row){
  const d=row&&row.kkData;
  if(!d || typeof d!=='object') return null;
  if(d.workbookSpreadsheetId) return d;
  return null;
}
function sheetLinksSetStatus(msg,type=''){
  const el=document.getElementById('sheetLinksStatus');
  if(!el)return;
  el.textContent=msg||'';
  el.className='sheet-links-status'+(type?' '+type:'');
  el.style.display=msg?'block':'none';
}
function renderSheetLinks(row){
  const list=document.getElementById('sheetLinksList');
  if(!list)return;
  const wb=sheetLinksGetWorkbook(row);
  if(wb){
    const url=wb.workbookUrl || `https://docs.google.com/spreadsheets/d/${encodeURIComponent(wb.workbookSpreadsheetId)}/edit`;
    list.innerHTML=`<div class="sheet-link-card" style="display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px;border:1px solid #dbe2ea;border-radius:12px;background:#fff;">
      <div class="sheet-link-name">
        <div style="font-size:15px;font-weight:800;color:#0f172a;"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-chart"/></svg> ${sheetLinksEsc(wb.workbookName||'Kertas Kerja SPIP')}</div>
        <div style="font-size:12px;color:#64748b;margin-top:5px;">${sheetLinksEsc(row.opd||'OPD')} · ${sheetLinksEsc(currentYear)} · seluruh sheet KK berada di dalam satu file</div>
      </div>
      <a class="sheet-link-open" style="white-space:nowrap;" href="${sheetLinksEsc(url)}" target="_blank" rel="noopener noreferrer">Buka Spreadsheet <svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-external"/></svg></a>
    </div>`;
  }else{
    list.innerHTML=`<div class="sheet-link-card" style="padding:16px;border:1px dashed #cbd5e1;border-radius:12px;background:#f8fafc;color:#64748b;">
      Spreadsheet Kertas Kerja untuk OPD ini belum dibuat pada tahun ${sheetLinksEsc(currentYear)}.
    </div>`;
  }
}
async function loadSheetLinksForRow(row){
  if(!row)return;
  renderSheetLinks(row);
  try{
    const data=await callServer('getKkSheets',{opdId:row.id,year:currentYear});
    if(data&&data.kkData)row.kkData=data.kkData;
    renderSheetLinks(row);
    return data;
  }catch(err){
    sheetLinksSetStatus('Gagal memuat link spreadsheet: '+err.message,'error');
    return null;
  }
}
function openSpreadsheetModal(id){
  const row=rows.find(r=>r.id===id);if(!row)return;
  const modal=document.getElementById('sheetLinksModal');
  modal.dataset.mode='spip';
  sheetLinksEditingRowId=id;
  modal.querySelector('.sheet-links-header h3').innerHTML='<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-chart"/></svg> SPREADSHEET KERTAS KERJA - <span id="sheetLinksOpdName"></span>';
  modal.querySelector('.sheet-links-body').innerHTML=`
    <div class="sheet-links-info">
      Satu OPD memiliki <b>satu Google Spreadsheet Kertas Kerja</b> untuk setiap tahun.
      Di dalam satu file tersebut tetap terdapat seluruh sheet KK sesuai workbook template.
      Website hanya menyimpan ID dan link spreadsheet, sehingga workbook tidak lagi dimuat/dirender di halaman ini.
    </div>
    <div class="sheet-links-status" id="sheetLinksStatus"></div>
    <div id="sheetLinksList"></div>
    <div style="margin-top:10px;font-size:11px;color:#64748b;line-height:1.45;">
      Template workbook dikendalikan oleh backend. Setiap OPD dibuat sebagai salinan <b>satu file</b> Google Spreadsheet, bukan satu file per sheet.
    </div>`;
  modal.querySelector('.sheet-links-footer').innerHTML='<button id="sheetLinksRefresh"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Muat Link</button><button class="primary" id="sheetLinksCreate"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-plus"/></svg> Buat/Sinkronkan Spreadsheet OPD</button><button id="sheetLinksCancel">Tutup</button>';
  document.getElementById('sheetLinksOpdName').textContent=row.opd||'Tanpa Nama';
  modal.classList.add('active');
  sheetLinksSetStatus('Memuat link spreadsheet...');
  loadSheetLinksForRow(row).then(data=>{
    if(!data?.kkData?.workbookSpreadsheetId && modal.classList.contains('active')) sheetLinksSetStatus('Spreadsheet OPD belum ada. Klik Buat/Sinkronkan, kemudian pilih Ya untuk melanjutkan.');
    else if(data) sheetLinksSetStatus('Spreadsheet OPD siap dibuka.','success');
  });
}
let kkSpreadsheetCreateBusy=false;
async function createSheetLinksForCurrentRow(){
  const row=rows.find(r=>r.id===sheetLinksEditingRowId);
  if(!row||kkSpreadsheetCreateBusy)return;
  const targetYear=currentYear,btn=document.getElementById('sheetLinksCreate'),refresh=document.getElementById('sheetLinksRefresh');
  kkSpreadsheetCreateBusy=true;
  if(btn)btn.disabled=true;if(refresh)refresh.disabled=true;
  try{
    const approved=await window.kawalConfirmSpreadsheet({
      title:'Buat / Sinkronkan KK SPIP?',
      description:`${row.opd||'OPD'} · Tahun ${targetYear}`,
      detail:'Server akan menggunakan kembali Spreadsheet KK SPIP yang sudah tersedia. Jika belum ada, server akan membuat file untuk OPD ini.',
      confirmText:'Ya, Buat / Sinkronkan'
    });
    if(!approved)return;
    sheetLinksSetStatus('Memeriksa dan menyinkronkan Google Spreadsheet OPD…');
    const result=await callServer('createKkSheets',{opdId:row.id,opd:row.opd||'OPD',year:targetYear});
    row.kkData=result.kkData||{};
    if(String(sheetLinksEditingRowId)===String(row.id)&&String(currentYear)===String(targetYear)){
      renderSheetLinks(row);
      sheetLinksSetStatus('Selesai. Spreadsheet KK SPIP siap dibuka.','success');
    }
  }catch(err){sheetLinksSetStatus('Gagal membuat/sinkronkan spreadsheet: '+err.message,'error');}
  finally{kkSpreadsheetCreateBusy=false;if(btn)btn.disabled=false;if(refresh)refresh.disabled=false;}
}
function closeSpreadsheetModal(){
  document.getElementById('sheetLinksModal')?.classList.remove('active');
  sheetLinksEditingRowId=null;
}


// ===== KK RTP =====
async function openKkRtp(id){const row=rows.find(r=>r.id===id);if(!row)return;const modal=document.getElementById('sheetLinksModal');modal.dataset.mode='rtp';document.querySelector('#sheetLinksModal .sheet-links-header h3').innerHTML=`<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clipboard"/></svg> SPREADSHEET KERTAS KERJA RTP - <span id="sheetLinksOpdName">${sheetLinksEsc(row.opd||'Tanpa Nama')}</span>`;document.querySelector('#sheetLinksModal .sheet-links-body').innerHTML='<div class="sheet-links-info">Satu OPD memiliki satu Google Spreadsheet <b>Kertas Kerja RTP</b> per tahun. Workbook dibuat dari template RTP dan ditempatkan pada folder OPD/tahun yang sama.</div><div class="sheet-links-status" id="sheetLinksStatus"></div><div id="sheetLinksList"></div>';document.querySelector('#sheetLinksModal .sheet-links-footer').innerHTML='<button id="sheetLinksRefresh"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Muat Link</button><button class="primary" id="sheetLinksCreate"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-plus"/></svg> Buat/Sinkronkan KK RTP</button><button id="sheetLinksCancel">Tutup</button>';sheetLinksEditingRowId=id;modal.classList.add('active');sheetLinksSetStatus('Memuat KK RTP...');try{const d=await callServer('getRtpKkSheets',{opdId:id,year:currentYear});row.kkRtpData=d.kkRtpData||{};renderRtpSheetLinks(row);if(!row.kkRtpData.workbookSpreadsheetId)sheetLinksSetStatus('KK RTP belum dibuat. Klik Buat/Sinkronkan, kemudian pilih Ya.');else sheetLinksSetStatus('KK RTP siap dibuka.','success');}catch(err){sheetLinksSetStatus('Gagal memuat KK RTP: '+err.message,'error');}}
function renderRtpSheetLinks(row){const l=document.getElementById('sheetLinksList');if(!l)return;const w=row.kkRtpData;if(w&&w.workbookSpreadsheetId){const u=w.workbookUrl||`https://docs.google.com/spreadsheets/d/${encodeURIComponent(w.workbookSpreadsheetId)}/edit`;l.innerHTML=`<div class="sheet-link-card"><div class="sheet-link-name"><div style="font-size:15px;font-weight:800;color:#0f172a;"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clipboard"/></svg> ${sheetLinksEsc(w.workbookName||'Kertas Kerja RTP')}</div><div style="font-size:12px;color:#64748b;margin-top:5px;">${sheetLinksEsc(row.opd||'OPD')} · ${sheetLinksEsc(currentYear)} · workbook RTP</div></div><a class="sheet-link-open" href="${sheetLinksEsc(u)}" target="_blank" rel="noopener noreferrer">Buka Spreadsheet <svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-external"/></svg></a></div>`;}else l.innerHTML=`<div class="sheet-link-card">KK RTP belum dibuat pada tahun ${sheetLinksEsc(currentYear)}.</div>`;}
async function createRtpSheetLinksForCurrentRow(){
  const row=rows.find(r=>r.id===sheetLinksEditingRowId);
  if(!row||kkSpreadsheetCreateBusy)return;
  const targetYear=currentYear,b=document.getElementById('sheetLinksCreate'),rf=document.getElementById('sheetLinksRefresh');
  kkSpreadsheetCreateBusy=true;
  if(b)b.disabled=true;if(rf)rf.disabled=true;
  try{
    const approved=await window.kawalConfirmSpreadsheet({
      title:'Buat / Sinkronkan KK RTP?',description:`${row.opd||'OPD'} · Tahun ${targetYear}`,
      detail:'Server akan memeriksa KK RTP yang sudah ada sebelum membuat salinan baru dari master RTP.',
      confirmText:'Ya, Buat / Sinkronkan'
    });
    if(!approved)return;
    sheetLinksSetStatus('Memeriksa dan menyinkronkan KK RTP…');
    const d=await callServer('createRtpKkSheets',{opdId:row.id,opd:row.opd||'OPD',year:targetYear});
    row.kkRtpData=d.kkRtpData||{};
    if(String(sheetLinksEditingRowId)===String(row.id)&&String(currentYear)===String(targetYear)){
      renderRtpSheetLinks(row);sheetLinksSetStatus('KK RTP berhasil tersedia.','success');
    }
  }catch(err){sheetLinksSetStatus('Gagal membuat/sinkronkan KK RTP: '+err.message,'error');}
  finally{kkSpreadsheetCreateBusy=false;if(b)b.disabled=false;if(rf)rf.disabled=false;}
}

// ===== LAPORAN PM SPIP & LAPORAN PEMANTAUAN RR_RTP =====
let reportUploadEditingRowId=null;
let reportUploadEditingType='pm_spip';

const REPORT_CONFIG={
  pm_spip:{title:'LAPORAN HASIL PM SPIP',folder:'Laporan Hasil PM SPIP',button:'Upload Laporan PM SPIP',icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-book"/></svg>',desc:'File akan otomatis disimpan ke Google Drive berdasarkan Tahun → Nama OPD → Laporan Hasil PM SPIP.'},
  sk_satgas:{title:'SK SATGAS SPIP',folder:'SK SATGAS SPIP',button:'Upload SK Satgas SPIP',icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-file"/></svg>',desc:'Satu file per OPD/tahun. Folder: Nama OPD → SK SATGAS SPIP-Nama OPD. Hapus file lama untuk mengganti.'},
  rr_rtp:{title:'LAPORAN PEMANTAUAN RR_RTP',folder:'Laporan Pemantauan RR_RTP',button:'Upload Laporan RR_RTP',icon:'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-book"/></svg>',desc:'File akan otomatis disimpan ke Google Drive berdasarkan Tahun → Nama OPD → Laporan Pemantauan RR_RTP.'}
};
function reportListForRow(row,type){if(type==='sk_satgas')return row.skSatgasReports||[];return type==='pm_spip'?(Array.isArray(row.pmSpipReports)?row.pmSpipReports:[]):(Array.isArray(row.rrRtpReports)?row.rrRtpReports:[]);}
function setReportListForRow(row,type,list){if(type==='sk_satgas'){row.skSatgasReports=list;return;}if(type==='pm_spip')row.pmSpipReports=list;else row.rrRtpReports=list;}
function reportSetStatus(msg,type=''){const e=document.getElementById('reportUploadStatus');if(!e)return;e.textContent=msg||'';e.className='sheet-links-status'+(type?' '+type:'');e.style.display=msg?'block':'none';}
function renderReportUploadList(row,type){const e=document.getElementById('reportUploadList');if(!e)return;const a=reportListForRow(row,type);const cfg=REPORT_CONFIG[type];if(!a.length){e.innerHTML=`<div class="sheet-link-card">Belum ada file pada folder <b>${sheetLinksEsc(cfg.folder)}</b>.</div>`;return;}e.innerHTML='<div class="rtp-file-list">'+a.map((f,i)=>{const done=!!f.gdriveId&&f.syncStatus==='done';const status=done?'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> Google Drive + R2':(f.syncStatus==='retrying'?'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Mengirim otomatis ke Google Drive':'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clock"/></svg> Google Drive menunggu pengiriman otomatis');const retry=driveRetryButton(f,{type:'report',opdId:row.id,reportType:type});const open=f.uploadId&&f.url?f.url:(f.gdriveId?`https://drive.google.com/file/d/${encodeURIComponent(f.gdriveId)}/view`:(f.url||'#'));const workflow=f.uploadId?`<button class="evidence-workflow-btn" data-opd-id="${sheetLinksEsc(row.id)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Laporan')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Alur Verifikasi</button>`:'';const preview=f.uploadId?`<button type="button" class="evidence-preview-btn" data-opd-id="${sheetLinksEsc(row.id)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Laporan')}" data-file-type="${sheetLinksEsc(f.fileType||'application/octet-stream')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-eye"/></svg> Pratinjau</button>`:'';const canDelete=type==='sk_satgas'||!['irban','bpkp'].includes(String(currentUser?.role||''));return `<div class="rtp-file-item"><div><div class="rtp-file-name">${cfg.icon} ${sheetLinksEsc(f.fileName||'Laporan')}</div><div class="rtp-file-meta">${status}${f.uploadedAt?' · '+sheetLinksEsc(f.uploadedAt):''}</div></div><div class="rtp-file-actions">${preview}${workflow}${retry}${canDelete?`<button class="report-delete-btn" data-index="${i}">Hapus</button>`:''}</div></div>`;}).join('')+'</div>';}
async function openReportUploadModal(id,type){const row=rows.find(r=>r.id===id);if(!row)return;reportUploadEditingRowId=id;reportUploadEditingType=type;document.getElementById('reportUploadInput').multiple=type!=='sk_satgas';const cfg=REPORT_CONFIG[type],modal=document.getElementById('reportUploadModal');if(!modal)return;const canUpload=type==='sk_satgas'||['admin','auditor','opd'].includes(String(currentUser?.role||''));const chooser=document.getElementById('reportUploadChoose');if(chooser)chooser.style.display=canUpload?'inline-flex':'none';document.getElementById('reportUploadTitle').innerHTML=`${cfg.icon} ${cfg.title} - <span id="reportUploadOpdName">${sheetLinksEsc(row.opd||'Tanpa Nama')}</span>`;document.getElementById('reportUploadDescription').textContent=cfg.desc;setUiLabel(document.getElementById('reportUploadChoose'),'upload',cfg.button);modal.classList.add('active');reportSetStatus(`Memuat folder ${cfg.folder}...`);try{const d=await callServer('getReportFiles',{opdId:id,year:currentYear,reportType:type});const list=Array.isArray(d.reports)?d.reports:[];setReportListForRow(row,type,list);row[type==='pm_spip'?'pmSpipFolder':'rrRtpFolder']=d.folderName||cfg.folder;row[type==='pm_spip'?'pmSpipFolderId':'rrRtpFolderId']=d.folderId||null;const driveLink=document.getElementById('reportUploadDriveLink');if(driveLink){driveLink.href=d.folderUrl||'#';driveLink.style.display=d.folderUrl?'inline-flex':'none';}renderReportUploadList(row,type);reportSetStatus(d.folderUrl?`Folder Google Drive terhubung: ${cfg.folder}.`:`Folder ${cfg.folder} siap dibuat saat upload.`,d.folderUrl?'success':'');}catch(err){reportSetStatus('Gagal memuat: '+err.message,'error');}}
function closeReportUploadModal(){document.getElementById('reportUploadModal')?.classList.remove('active');reportUploadEditingRowId=null;}
async function uploadReportFileClient(row,type,file,existingUploadId=null){if(!file)return null;if(file.size>MAX_FILE_UPLOAD_BYTES)throw new Error('File terlalu besar! Maks 10 MB per file.');const uploadId=existingUploadId||crypto.randomUUID();const payload={__binaryFile:file,opdId:row.id,opdName:row.opd||'OPD',reportType:type,year:currentYear,fileName:file.name,fileType:file.type||'application/octet-stream',uploadId};const result=await callServerWithRetry('uploadReportFile',payload,3);return{url:result.url,fileName:result.fileName,gdriveId:result.gdriveId||null,syncStatus:result.syncStatus||'pending',syncError:result.driveError||null,uploadId:result.uploadId||uploadId,r2Key:result.r2Key||null,r2Saved:!!result.r2Saved,folderName:result.folderName||REPORT_CONFIG[type].folder,gdriveFolderId:result.folderId||null};}
async function retryReportFile(row,type,item){
  const latest=await callServerWithRetry('getReportFiles',{opdId:row.id,year:currentYear,reportType:type},1);
  if(Array.isArray(latest?.reports))setReportListForRow(row,type,latest.reports);
  renderReportUploadList(row,type);return {queued:true,automatic:true};
}

document.getElementById('reportUploadChoose')?.addEventListener('click',()=>document.getElementById('reportUploadInput')?.click());
document.getElementById('reportUploadInput')?.addEventListener('change',async e=>{const row=rows.find(r=>r.id===reportUploadEditingRowId),type=reportUploadEditingType;if(!row||!e.target.files?.length)return;const files=Array.from(e.target.files);try{if(type==='sk_satgas'&&(files.length!==1||reportListForRow(row,type).length))throw new Error('Hanya satu SK Satgas. Hapus file lama sebelum mengganti.');validateSelectedUploadFiles(files,'file laporan');}catch(err){reportSetStatus(' '+err.message,'error');e.target.value='';return;}let done=0,failed=0;for(const file of files){const uploadId=crypto.randomUUID();const pendingRecord={type:'report',uploadId,opdId:row.id,opdName:row.opd||'OPD',reportType:type,year:currentYear,file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};pendingUploadFiles.set(uploadId,file);if(!await savePendingUploadToIndexedDB(pendingRecord)){pendingUploadFiles.delete(uploadId);failed++;continue;}try{reportSetStatus(`Mengunggah ${done+failed+1}/${files.length}: ${file.name}`);const r=await uploadReportFileClient(row,type,file,uploadId);const list=reportListForRow(row,type);const item={url:r.url||'',fileName:r.fileName||file.name,gdriveId:r.gdriveId||null,syncStatus:r.syncStatus||'pending',syncError:r.syncError||null,r2Key:r.r2Key||null,fileType:file.type||'application/octet-stream',uploadId:r.uploadId||uploadId,folderName:r.folderName||REPORT_CONFIG[type].folder,gdriveFolderId:r.gdriveFolderId||null,uploadedAt:new Date().toISOString()};const existing=list.find(x=>x&&x.uploadId===item.uploadId);if(existing)Object.assign(existing,item);else list.push(item);setReportListForRow(row,type,list);renderReportUploadList(row,type);render();done++;if(r.r2Saved&&r.r2Key){pendingUploadFiles.delete(uploadId);await deletePendingUploadFromIndexedDB(uploadId);}else{pendingUploadFiles.set(uploadId,file);pendingRecord.r2Key=null;pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);}}catch(err){failed++;pendingUploadFiles.set(uploadId,file);pendingRecord.lastError=err?.message||String(err);pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);const list=reportListForRow(row,type);list.push({url:'',fileName:file.name,gdriveId:null,syncStatus:'retrying',syncError:err.message,r2Key:null,fileType:file.type||'application/octet-stream',uploadId,localPending:true,folderName:REPORT_CONFIG[type].folder,uploadedAt:new Date().toISOString()});setReportListForRow(row,type,list);renderReportUploadList(row,type);}}reportSetStatus(failed?`Selesai: ${done} berhasil, ${failed} gagal.`:`${done} file diterima R2; Google Drive diproses otomatis tanpa klik ulang.`,failed?'error':'success');e.target.value='';});
document.getElementById('reportUploadList')?.addEventListener('click',async e=>{const db=e.target.closest('.report-delete-btn');if(db){const row=rows.find(r=>r.id===reportUploadEditingRowId);if(!row)return;const list=reportListForRow(row,reportUploadEditingType),f=list[Number(db.dataset.index)];if(!f)return;try{reportSetStatus('Menghapus...');const d=await callServerWithRetry('deleteReportFile',{opdId:row.id,year:currentYear,fileUrl:f.url,uploadId:f.uploadId||null,r2Key:f.r2Key||null,gdriveId:f.gdriveId||null,reportType:reportUploadEditingType},2);if(f.uploadId){pendingUploadFiles.delete(f.uploadId);await deletePendingUploadFromIndexedDB(f.uploadId);}setReportListForRow(row,reportUploadEditingType,Array.isArray(d.reports)?d.reports:[]);renderReportUploadList(row,reportUploadEditingType);render();reportSetStatus('File laporan dihapus.','success');}catch(err){reportSetStatus('Gagal hapus: '+err.message,'error');}}});
document.getElementById('reportUploadRefresh')?.addEventListener('click',()=>{if(reportUploadEditingRowId)openReportUploadModal(reportUploadEditingRowId,reportUploadEditingType);});
document.getElementById('reportUploadClose')?.addEventListener('click',closeReportUploadModal);document.getElementById('reportUploadCloseFooter')?.addEventListener('click',closeReportUploadModal);

// ===== EVIDENCE RTP =====
let rtpEvidenceEditingRowId=null;function rtpEvidenceSetStatus(msg,type=''){const e=document.getElementById('rtpEvidenceStatus');if(!e)return;e.textContent=msg||'';e.className='sheet-links-status'+(type?' '+type:'');e.style.display=msg?'block':'none';}

async function replaceRtpEvidenceFile(row, uploadId, file, ui) {
  if (!row || !uploadId || !file) return;
  if (file.size > MAX_FILE_UPLOAD_BYTES) throw new Error('File terlalu besar! Maks 10 MB per file.');
  if (ui?.button) { ui.button.disabled = true; setUiLabel(ui.button,'clock','Mengganti...'); }
  try {
    const d = await callServerWithRetry('replaceRtpEvidence', {
      __binaryFile: file,
      opdId: row.id,
      year: currentYear,
      uploadId,
      fileName: file.name,
      fileType: file.type || 'application/octet-stream'
    }, 3);
    row.rtpEvidence = Array.isArray(d.rtpEvidence) ? d.rtpEvidence : (row.rtpEvidence || []);
    renderRtpEvidenceList(row);
    updateRtpVerificationTableSummary(row);
    render();
    rtpEvidenceSetStatus('File sudah diganti di R2 dan Google Drive. File lama tidak dibuat sebagai file tambahan. Menunggu verifikasi Inspektorat.','success');
  } finally {
    if (ui?.button) { ui.button.disabled = false; setUiLabel(ui.button,'refresh','Ganti File'); }
  }
}

function renderRtpEvidenceList(row){
  const e=document.getElementById('rtpEvidenceList');
  if(!e)return;
  const a=Array.isArray(row.rtpEvidence)?row.rtpEvidence:[];
  const summary=getFileVerificationSummary(a);
  const summaryHtml=`<div class="rtp-verification-summary"><div><strong>Persentase Verifikasi Evidence RTP</strong><b>${summary.percentage.toFixed(0)}%</b></div><div class="rtp-verification-stats">${summary.total} file · Verifikasi selesai ${summary.progress.toFixed(0)}% · Diterima ${summary.accepted} · Catatan ${summary.withNotes} · Dikembalikan ${summary.returned}</div><div class="rtp-verification-legend">Bobot otomatis: Diterima 100% · Diterima dengan Catatan 75% · Dikembalikan 0%</div></div>`;
  if(!a.length){e.innerHTML=summaryHtml+'<div class="sheet-link-card">Belum ada evidence RTP.</div>';updateRtpVerificationTableSummary(row);return;}
  e.innerHTML=summaryHtml+'<div class="rtp-file-list">'+a.map((f,i)=>{
    const status=f.gdriveId?'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> Google Drive + R2':(f.syncStatus==='retrying'?'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Mengirim otomatis ke Google Drive':'<svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clock"/></svg> Mengirim ke Google Drive');
    const retry=driveRetryButton(f,{type:'rtp',opdId:row.id});
    const v=normalizeVerification(f?.verification);
    const verifyScore=getVerificationScore(f);
    const canReplace=f?.uploadId && v.status==='dikembalikan';
    const replacementNotice=f?.replacementStatus==='menunggu_verifikasi' ? `<div class="file-replacement-notice"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> File sudah diganti${f.replacedAt?' pada '+sheetLinksEsc(formatVerificationDate(f.replacedAt)):''}. File lama tidak diduplikasi. Menunggu verifikasi Inspektorat.</div>` : '';
    const replaceHtml=canReplace ? `<button class="rtp-replace-btn" data-upload-id="${sheetLinksEsc(f.uploadId)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-refresh"/></svg> Ganti File</button><input type="file" class="rtp-replace-input" hidden accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.mp4,.webm,.mov,.avi,.mkv,.xlsx,.xls,.ppt,.pptx">` : '';
    const canLegacyVerify=['admin','auditor','ppupd','irban'].includes(String(currentUser?.role||''));
    const workflowButton=f?.uploadId?`<button class="evidence-workflow-btn" data-opd-id="${sheetLinksEsc(row.id)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Evidence RTP')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Alur Verifikasi</button>`:'';const previewButton=f?.uploadId?`<button type="button" class="evidence-preview-btn" data-opd-id="${sheetLinksEsc(row.id)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Evidence RTP')}" data-file-type="${sheetLinksEsc(f.fileType||'application/octet-stream')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-eye"/></svg> Pratinjau</button>`:'';
    const verifyHtml=(f?.uploadId&&canLegacyVerify)?`<div class="file-verification-panel rtp-verification-panel is-${v.status||'pending'}">
      <div class="file-verification-head"><strong><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Verifikasi Inspektorat</strong><span class="verification-score-badge">${verifyScore}%</span></div>
      ${replacementNotice}
      <div class="verification-form-grid">
        <label>Nama Pemeriksa<input type="text" maxlength="100" class="rtp-verify-examiner" value="${sheetLinksEsc(v.examinerName)}" placeholder="Ketik nama pemeriksa"></label>
        <label>Hasil Verifikasi<select class="rtp-verify-status">${verificationStatusOptions(v.status)}</select></label>
      </div>
      <label class="verify-note-label">Catatan Pemeriksa<textarea maxlength="1000" class="rtp-verify-note" placeholder="Catatan, alasan pengembalian, atau koreksi yang perlu ditindaklanjuti...">${sheetLinksEsc(v.note)}</textarea></label>
      <div class="verification-save-row"><span class="verification-updated">${v.verifiedAt ? 'Diverifikasi: '+sheetLinksEsc(formatVerificationDate(v.verifiedAt)) : 'Belum diverifikasi'}</span><button class="verification-save-btn rtp-verification-save" data-upload-id="${sheetLinksEsc(f.uploadId)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-save"/></svg> Simpan Verifikasi</button>${replaceHtml}</div>
    </div>`:(f?.uploadId?`<div class="file-verification-legacy">Alur audit: Asesor PM OPD memeriksa → Auditor / PPUPD mengirim → BPKP verifikator akhir.${replacementNotice}${replaceHtml}</div>`:'<div class="file-verification-legacy"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-alert"/></svg> File lama belum memiliki identitas upload. Upload ulang untuk mengaktifkan verifikasi.</div>');
    const canDeleteRtp=!['irban','bpkp'].includes(String(currentUser?.role||''));
    return `<div class="rtp-file-item rtp-file-item-expanded"><div class="rtp-file-top"><div><div class="rtp-file-name"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-file"/></svg> ${sheetLinksEsc(f.fileName||'File')}</div><div class="rtp-file-meta">${status}${f.uploadedAt?' · '+sheetLinksEsc(f.uploadedAt):''}</div></div><div class="rtp-file-actions">${previewButton}${workflowButton}${retry}${canDeleteRtp?`<button class="rtp-delete-btn" data-index="${i}">Hapus</button>`:''}</div></div>${verifyHtml}</div>`;
  }).join('')+'</div>';
  updateRtpVerificationTableSummary(row);
}

async function openRtpEvidenceModal(id){const row=rows.find(r=>r.id===id);if(!row)return;const canUpload=['admin','auditor','opd'].includes(String(currentUser?.role||''));['rtpEvidenceChoose','rtpEvidenceFolderSave'].forEach(k=>{const el=document.getElementById(k);if(el)el.style.display=canUpload?'inline-flex':'none';});const modal=document.getElementById('rtpEvidenceModal');const opdName=document.getElementById('rtpEvidenceOpdName');if(!modal||!opdName){console.error('Modal Evidence RTP belum tersedia di DOM.');return;}rtpEvidenceEditingRowId=id;opdName.textContent=row.opd||'Tanpa Nama';const folderInput=document.getElementById('rtpEvidenceFolderName');const preview=document.getElementById('rtpEvidenceFolderPreview');const setPreview=()=>{if(preview)preview.textContent=(folderInput?.value||'').trim()||'Evidence RTP';};if(folderInput){folderInput.value=row.rtpEvidenceFolder||'Evidence RTP';folderInput.oninput=setPreview;}setPreview();modal.classList.add('active');rtpEvidenceSetStatus('Memuat daftar evidence RTP...');try{const d=await callServer('getRtpEvidence',{opdId:id,year:currentYear});row.rtpEvidence=Array.isArray(d.rtpEvidence)?d.rtpEvidence:[];row.rtpEvidenceFolder=d.folderName||row.rtpEvidenceFolder||'Evidence RTP';row.rtpEvidenceFolderId=d.folderId||row.rtpEvidenceFolderId||null;row.rtpEvidenceFolderUrl=d.folderUrl||row.rtpEvidenceFolderUrl||null;if(folderInput)folderInput.value=row.rtpEvidenceFolder;setPreview();renderRtpEvidenceList(row);rtpEvidenceSetStatus(row.rtpEvidenceFolderUrl?'Folder Google Drive terhubung. Silakan upload file.':'Silakan tulis nama folder, lalu upload file.','success');}catch(err){rtpEvidenceSetStatus('Gagal memuat: '+err.message,'error');}}
async function uploadRtpEvidence(file){
  const row=rows.find(r=>r.id===rtpEvidenceEditingRowId);
  if(!row||!file)return;
  if(file.size>MAX_FILE_UPLOAD_BYTES)throw new Error('File melebihi 10 MB per file');
  const folderInput=document.getElementById('rtpEvidenceFolderName');
  const folderName=(folderInput?.value||row.rtpEvidenceFolder||'Evidence RTP').trim()||'Evidence RTP';
  if(folderName.length>100)throw new Error('Nama folder maksimal 100 karakter');
  row.rtpEvidenceFolder=folderName;
  rtpEvidenceSetStatus('Mengunggah ke R2...');
  const uploadId=crypto.randomUUID();
  const pendingRecord={type:'rtp',uploadId,opdId:row.id,opdName:row.opd||'OPD',year:currentYear,folderName,file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};
  pendingUploadFiles.set(uploadId,file);await persistUploadBeforeSend(pendingRecord);
  const d=await callServerWithRetry('uploadRtpEvidence',{__binaryFile:file,opdId:row.id,opdName:row.opd||'OPD',year:currentYear,folderName,fileName:file.name,fileType:file.type||'application/octet-stream',uploadId},3);
  if(d.r2Saved&&d.r2Key){pendingUploadFiles.delete(uploadId);await deletePendingUploadFromIndexedDB(uploadId);}else{pendingRecord.r2Key=null;pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);}
  row.rtpEvidence=Array.isArray(d.rtpEvidence)?d.rtpEvidence:[];row.rtpEvidenceFolder=d.folderName||folderName;row.rtpEvidenceFolderId=d.gdriveFolderId||row.rtpEvidenceFolderId||null;row.rtpEvidenceFolderUrl=d.folderUrl||row.rtpEvidenceFolderUrl||null;renderRtpEvidenceList(row);render();
  rtpEvidenceSetStatus(d.syncStatus==='done'?'File masuk Google Drive + R2.':(d.syncStatus==='retrying'?'File tersimpan di R2; pengiriman dan verifikasi Google Drive berjalan otomatis.':'File tersimpan di R2; pengiriman dan verifikasi Google Drive berjalan otomatis.'),'success');
}

document.getElementById('rtpEvidenceFolderSave')?.addEventListener('click',async()=>{const row=rows.find(r=>r.id===rtpEvidenceEditingRowId);const input=document.getElementById('rtpEvidenceFolderName');const preview=document.getElementById('rtpEvidenceFolderPreview');if(!row||!input)return;const folderName=(input.value||'').trim()||'Evidence RTP';if(folderName.length>100){rtpEvidenceSetStatus('Nama folder maksimal 100 karakter.','error');return;}try{rtpEvidenceSetStatus('Menyimpan nama folder...');const d=await callServerWithRetry('saveRtpEvidenceFolder',{opdId:row.id,year:currentYear,folderName});row.rtpEvidenceFolder=d.folderName||folderName;row.rtpEvidenceFolderId=d.gdriveFolderId||null;row.rtpEvidenceFolderUrl=d.folderUrl||null;input.value=row.rtpEvidenceFolder;if(preview)preview.textContent=row.rtpEvidenceFolder;rtpEvidenceSetStatus(d.folderUrl?'Folder Google Drive berhasil dibuat/ditautkan. File berikutnya akan masuk ke folder ini.':'Nama folder tersimpan.','success');}catch(err){rtpEvidenceSetStatus('Gagal menyimpan nama folder: '+err.message,'error');}});document.getElementById('rtpEvidenceChoose')?.addEventListener('click',()=>document.getElementById('rtpEvidenceInput')?.click());document.getElementById('rtpEvidenceInput')?.addEventListener('change',async e=>{
  const files=Array.from(e.target.files||[]);
  try {
    validateSelectedUploadFiles(files, 'file Evidence RTP');
  } catch(err) {
    rtpEvidenceSetStatus(' ' + err.message, 'error');
    e.target.value='';
    return;
  }
  let cursor=0, failed=0, done=0;
  const worker=async()=>{
    while(cursor<files.length){
      const f=files[cursor++];
      try{await uploadRtpEvidence(f);done++;}
      catch(err){failed++;rtpEvidenceSetStatus(`Upload ${done+failed}/${files.length} — gagal: ${err.message}`,'error');}
    }
  };
  const workers=Array.from({length:Math.min(3,Math.max(1,files.length))},()=>worker());
  await Promise.all(workers);
  rtpEvidenceSetStatus(failed?`Selesai: ${done} berhasil, ${failed} gagal.`:`${done} file diterima R2; Google Drive diproses otomatis tanpa klik ulang.` ,failed?'error':'success');
  e.target.value='';
});document.getElementById('rtpEvidenceList')?.addEventListener('click',async e=>{
  const vb=e.target.closest('.rtp-verification-save');
  if(vb){
    const row=rows.find(r=>r.id===rtpEvidenceEditingRowId); if(!row)return;
    const file=(row.rtpEvidence||[]).find(x=>x&&x.uploadId===vb.dataset.uploadId); if(!file)return;
    const panel=vb.closest('.file-verification-panel');
    const statusEl=panel?.querySelector('.verification-updated');
    try{
      if(statusEl)setUiLabel(statusEl,'clock','Menyimpan verifikasi...');
      await saveRtpEvidenceVerification(row,file.uploadId,{
        name:panel?.querySelector('.rtp-verify-examiner'),
        note:panel?.querySelector('.rtp-verify-note'),
        status:panel?.querySelector('.rtp-verify-status'),
        button:vb
      });
      if(statusEl)statusEl.style.color='#166534';
    }catch(err){if(statusEl){statusEl.textContent=' '+(err.message||err);statusEl.style.color='#b91c1c';}}
    return;
  }
  const rpb=e.target.closest('.rtp-replace-btn');
  if(rpb){
    const input=rpb.parentElement?.querySelector('.rtp-replace-input');
    if(input) input.click();
    return;
  }
  const rpi=e.target.closest('.rtp-replace-input');
  if(rpi) return;
  const b=e.target.closest('.rtp-delete-btn');if(!b)return;const row=rows.find(r=>r.id===rtpEvidenceEditingRowId);if(!row)return;const f=(row.rtpEvidence||[])[Number(b.dataset.index)];if(!f)return;try{rtpEvidenceSetStatus('Menghapus...');const d=await callServerWithRetry('deleteRtpEvidence',{opdId:row.id,year:currentYear,fileUrl:f.url,uploadId:f.uploadId||null,r2Key:f.r2Key||null,gdriveId:f.gdriveId||null});row.rtpEvidence=Array.isArray(d.rtpEvidence)?d.rtpEvidence:[];renderRtpEvidenceList(row);render();rtpEvidenceSetStatus('File dihapus.','success');}catch(err){rtpEvidenceSetStatus('Gagal hapus: '+err.message,'error');}});
document.getElementById('rtpEvidenceList')?.addEventListener('change',async e=>{
  const input=e.target.closest('.rtp-replace-input');
  if(!input) return;
  const row=rows.find(r=>r.id===rtpEvidenceEditingRowId); if(!row) return;
  const file=input.files?.[0]; input.value=''; if(!file) return;
  const fileObj=(row.rtpEvidence||[]).find(x=>x&&x.uploadId===input.closest('.rtp-file-item')?.querySelector('.rtp-replace-btn')?.dataset.uploadId);
  if(!fileObj) return;
  const button=input.closest('.rtp-file-item')?.querySelector('.rtp-replace-btn');
  try{await replaceRtpEvidenceFile(row,fileObj.uploadId,file,{button});}
  catch(err){rtpEvidenceSetStatus('Gagal ganti file: '+(err.message||err),'error');}
});
document.getElementById('rtpEvidenceRefresh')?.addEventListener('click',()=>{if(rtpEvidenceEditingRowId)openRtpEvidenceModal(rtpEvidenceEditingRowId);});function closeRtpEvidenceModal(){document.getElementById('rtpEvidenceModal')?.classList.remove('active');rtpEvidenceEditingRowId=null;}document.getElementById('rtpEvidenceClose')?.addEventListener('click',closeRtpEvidenceModal);document.getElementById('rtpEvidenceCloseFooter')?.addEventListener('click',closeRtpEvidenceModal);

// ============================================================
// PENJAMINAN KUALITAS / QUALITY ASSURANCE APIP
// Berbasis langsung pada Template_Penjaminan_Kualitas_QA_APIP_KAWAL_SPIP.xlsx.
// Evidence tetap diunggah melalui kolom Evidence Struktur & Proses; QA hanya
// menarik dan menautkan evidence dari API yang sama (read-only).
// ============================================================
function qaApipParseFiles(value){
  if(Array.isArray(value)) return value.filter(Boolean);
  if(typeof value==='string' && value.trim()){try{const x=JSON.parse(value);return Array.isArray(x)?x.filter(Boolean):[];}catch{}}
  return [];
}
function qaApipLinkedFiles(row,subCode,paramId,level){
  const item=row?.subunsurs?.[subCode]?.[paramId];
  return qaApipParseFiles(item?.['files'+level]);
}
function qaApipFileUrl(file){return String(file?.url||file?.webViewLink||file?.driveUrl||'');}
function qaApipFileName(file,index=0){return String(file?.fileName||file?.name||`Evidence ${index+1}`);}
function countStructureEvidenceFiles(subunsurs){
  let total=0;const source=subunsurs||{};
  Object.keys(SUBUNSUR_DATA||{}).forEach(subCode=>{
    (SUBUNSUR_DATA[subCode]?.params||[]).forEach(p=>{
      const item=source?.[subCode]?.[p.id];
      for(let lv=1;lv<=5;lv++) total+=qaApipParseFiles(item?.['files'+lv]).length;
    });
  });
  return total;
}
let qaApipMaster=null;
let qaApipCurrentRow=null;
let qaApipEditingRowId=null;
let qaApipStateMap=new Map();
let qaApipSaveTimers=new Map();
let qaApipPendingRows=new Map();
let qaApipTab='form';
let qaApipEvidenceFiles=[];
let qaApipEvidenceIndex=new Map();
let qaApipSourceFilesCount=0;
let qaApipEvidenceUnmapped=[];
let qaApipExtraItems=new Map(); // one review per overflow file, not a fake Excel template row
let qaApipDiagnosticPage=0;
let qaApipSearchTimer=null;
const QA_APIP_DIAGNOSTIC_PAGE_SIZE=30;
let qaApipEvidenceLocationMap=null;
let qaApipMasterIndex=new Map();
let qaApipFilters={search:'',subCode:'all',grade:'all',target:'all',page:0};
const QA_APIP_PAGE_SIZE=35;
// Layar QA dikelompokkan per parameter; 671 baris tetap dipakai untuk penilaian dan ekspor.
const QA_APIP_PARAMETER_PAGE_SIZE=6;
const QA_APIP_GRADE_ORDER=['E','D','C','B','A'];
const QA_APIP_TARGET_LABEL={T1:'KK3.1',T2:'KK3.2',T3:'KK3.3',T4:'KK3.4'};
function qaApipSetStatus(msg,type=''){
  const el=document.getElementById('qaApipStatus');if(!el)return;
  el.textContent=msg||'';el.className='qa-apip-status'+(type?' '+type:'');el.style.display=msg?'block':'none';
}
function qaApipKey(itemId){return String(itemId||'');}
function qaApipGetState(itemId){return qaApipStateMap.get(qaApipKey(itemId))||{};}
function qaApipSetState(itemId,value){qaApipStateMap.set(qaApipKey(itemId),{...value});}
function qaApipLocationKey(subCode,paramId,grade,itemNo){return `${String(subCode||'')}|${String(paramId||'')}|${String(grade||'').toUpperCase()}|${Number(itemNo)||0}`;}
function qaApipToScore(state={}){
  const availability=String(state.availability||'');
  if(!availability||availability==='N/A')return null;
  if(availability==='Tidak Ada')return 0;
  const substance=String(state.substance||'');
  if(!substance)return null;
  if(substance==='Tidak Sesuai')return 0;
  return state.validity==='Ya'&&state.periodOk==='Ya'&&substance==='Sesuai'?1:0.5;
}
function qaApipConclusion(state={},score=qaApipToScore(state)){
  if(state.availability==='N/A')return 'N/A';
  if(score===null||score===undefined)return 'Belum dinilai';
  if(score===1)return 'Memenuhi';
  if(score===0.5)return 'Memenuhi Sebagian';
  return 'Tidak Memenuhi';
}
function qaApipNormalizeState(x={}){
  const s={availability:x.availability||'',identityDoc:x.identityDoc||'',validity:x.validity||'',periodOk:x.periodOk||'',substance:x.substance||'',note:x.note||'',fileUploadId:String(x.fileUploadId||''),updatedAt:Number(x.updatedAt||0)};
  s.score=qaApipToScore(s);s.conclusion=qaApipConclusion(s,s.score);return s;
}
async function ensureQaApipMasterLoaded(forceReload=false){
  if(qaApipMaster&&!forceReload)return qaApipMaster;
  // Versi dinamis mencegah browser/CDN memakai master QA APIP lama setelah deploy.
  const asset='/qa-apip-workbook-master.json';
  let data=null,lastError='';
  for(const [url,cacheMode] of [[`${asset}?v=20261104-perf-qa-v1`,'force-cache'],[`${asset}?retry=${Date.now()}`,'no-store']]){
    try{
      const response=await fetch(url,{cache:cacheMode});
      if(!response.ok){lastError=`HTTP ${response.status} pada ${url}`;continue;}
      data=await response.json();
      if(data&&Array.isArray(data.items)&&data.items.length===671&&Array.isArray(data.rekapParameters)&&Array.isArray(data.rekapUnsur))break;
      data=null;lastError='Isi master tidak cocok dengan template 671 item.';
    }catch(err){lastError=String(err?.message||err);}
  }
  if(!data)throw new Error(`Master QA APIP tidak dapat dimuat atau tidak valid (${lastError||'respons kosong'}). Pastikan qa-apip-workbook-master.json ikut ter-deploy di folder public.`);
  qaApipMaster=data;
  qaApipMasterIndex=new Map();
  qaApipMaster.items.forEach(it=>qaApipMasterIndex.set(qaApipLocationKey(it.subCode,it.paramId,it.grade,it.itemNo),it));
  return qaApipMaster;
}
function qaApipNormalizeSubCode(value){
  return String(value??'').trim().replace(/\s+/g,'');
}
function qaApipNormalizeParamId(value,subCode=''){
  let result=String(value??'').trim().replace(/\s+/g,'');
  if(!result)return '';
  // Kompatibilitas untuk ID lama berbentuk 3.1-1; format workbook adalah 3.1.1.
  result=result.replace(/^(\d+(?:\.\d+)*)-(\d+)$/,'$1.$2');
  if(/^\d+$/.test(result)&&subCode)result=`${subCode}.${result}`;
  return result;
}
function qaApipEvidenceKey(subCode,paramId,grade){
  return `${qaApipNormalizeSubCode(subCode)}|${qaApipNormalizeParamId(paramId,qaApipNormalizeSubCode(subCode))}|${String(grade||'').trim().toUpperCase()}`;
}
// Resolve old uploads by the SAME evidenceKey used by Evidence Struktur & Proses.
// Historical rows may have empty/inconsistent target/subunsur/parameter metadata.
// Never silently discard a file merely because its metadata is incomplete.
function qaApipEvidenceMasterLocations(){
  if(qaApipEvidenceLocationMap)return qaApipEvidenceLocationMap;
  const map=new Map();
  for(const group of (workbookEvidenceMaster?.mergedEvidence?.groups||[])){
    for(const variant of (group.variants||[])){
      if(!variant.variantKey)continue;
      const locationKey=String(variant.variantKey).trim().toUpperCase();
      const previous=map.get(locationKey);
      map.set(locationKey,{
        subCode:qaApipNormalizeSubCode(group.subCode),
        paramId:qaApipNormalizeParamId(group.parameterKey,group.subCode),
        targetCodes:[...new Set([...(previous?.targetCodes||[]),...(variant.targets||[variant.primaryTarget]).map(t=>String(t||'').toUpperCase()).filter(t=>/^T[1-4]$/.test(t))])]
      });
    }
  }
  qaApipEvidenceLocationMap=map;return map;
}
function qaApipNormalizeEvidenceRecord(file){
  const evidenceKey=String(file.evidenceKey||file.evidence_key||'').trim();
  const location=qaApipEvidenceMasterLocations().get(evidenceKey.toUpperCase());
  // Evidence keys from older deployments still use SP-1_1-1-T1 convention.
  const legacy=evidenceKey.match(/^SP-(\d+)_(\d+)-(\d+)-(T[1-4])$/i);
  let subCode=qaApipNormalizeSubCode(location?.subCode||file.subunsur||file.subCode||'');
  if(!subCode&&legacy)subCode=`${legacy[1]}.${legacy[2]}`;
  let paramId=qaApipNormalizeParamId(location?.paramId||file.paramId||file.param_id||'',subCode);
  if(!paramId&&legacy)paramId=`${legacy[1]}.${legacy[2]}.${legacy[3]}`;
  let grade=String(file.grade||'').trim().toUpperCase();
  if(!grade)grade=({1:'E',2:'D',3:'C',4:'B',5:'A'})[Number(file.level)]||'';
  const storedTarget=String(file.targetCode||file.target_code||'').trim().toUpperCase();
  let targetCodes=(location?.targetCodes||[]).slice();
  if(!targetCodes.length&&legacy)targetCodes=[legacy[4].toUpperCase()];
  if(!targetCodes.length&&/^T[1-4]$/.test(storedTarget))targetCodes=[storedTarget];
  // In a one-target OPD account, a legacy row without target still belongs
  // to that account's sole scope; multi-target accounts are never guessed.
  const allowed=assessmentAllowedTargets(qaApipCurrentRow||'');
  if(!targetCodes.length&&allowed.length===1&&subCode&&paramId)targetCodes=[allowed[0]];
  const locationValid=Boolean(subCode&&paramId&&QA_APIP_GRADE_ORDER.includes(grade));
  return {...file,evidenceKey,subunsur:subCode,paramId,grade,targetCode:targetCodes[0]||'',
    qaTargetCodes:targetCodes,qaLocationValid:locationValid,
    qaMappingWarning:locationValid&&targetCodes.length?'':(!locationValid?'Subunsur, parameter, atau Grade belum dapat dikenali':'Target KK3.1–KK3.4 belum dapat dikenali')};
}
function qaApipIndexEvidence(files){
  qaApipVariantTargetMap=null;qaApipEvidenceLocationMap=null;
  qaApipEvidenceIndex=new Map();qaApipEvidenceUnmapped=[];
  const seen=new Set(),all=[],targetOrder={T1:1,T2:2,T3:3,T4:4};
  const original=Array.isArray(files)?files:[];
  qaApipSourceFilesCount=original.length;
  for(const f of original){
    if(!f)continue;
    const file=qaApipNormalizeEvidenceRecord(f);
    // getWorkbookEvidenceFiles always returns active R2 rows. No secondary
    // r2Key/name condition is imposed here that the source module doesn't use.
    const identity=String(file.uploadId||file.upload_id||file.r2Key||file.r2_key||file.url||'');
    if(identity&&seen.has(identity))continue;
    if(identity)seen.add(identity);
    all.push(file);
    if(!file.qaLocationValid||!file.qaTargetCodes.length){qaApipEvidenceUnmapped.push(file);continue;}
    const key=qaApipEvidenceKey(file.subunsur,file.paramId,file.grade);
    if(!qaApipEvidenceIndex.has(key))qaApipEvidenceIndex.set(key,[]);
    qaApipEvidenceIndex.get(key).push(file);
  }
  all.sort((a,b)=>(targetOrder[a.targetCode]||9)-(targetOrder[b.targetCode]||9)
    ||String(a.subunsur).localeCompare(String(b.subunsur),'id',{numeric:true})
    ||String(a.paramId).localeCompare(String(b.paramId),'id',{numeric:true})
    ||String(a.grade).localeCompare(String(b.grade))||String(a.fileName||'').localeCompare(String(b.fileName||'')));
  for(const list of qaApipEvidenceIndex.values())list.sort((a,b)=>(targetOrder[a.targetCode]||9)-(targetOrder[b.targetCode]||9)
    ||Number(a.createdAt||0)-Number(b.createdAt||0)||String(a.fileName||'').localeCompare(String(b.fileName||'')));
  qaApipEvidenceFiles=all;
}

let qaApipVariantTargetMap=null;
function qaApipFileTargetCodes(file){
  const key=String(file?.evidenceKey||file?.evidence_key||'');
  if(!qaApipVariantTargetMap){
    qaApipVariantTargetMap=new Map();
    for(const group of (workbookEvidenceMaster?.mergedEvidence?.groups||[])){
      for(const variant of (group.variants||[])){
        const targets=[...new Set((variant.targets||[]).map(x=>String(x).toUpperCase()).filter(x=>['T1','T2','T3','T4'].includes(x)))];
        if(variant.variantKey){const key=String(variant.variantKey);qaApipVariantTargetMap.set(key,[...new Set([...(qaApipVariantTargetMap.get(key)||[]),...targets])]);}
      }
    }
  }
  // The normalized per-file locations are authoritative when older metadata
  // was reconstructed from workbook variants or permitted single-target scope.
  if(Array.isArray(file?.qaTargetCodes)&&file.qaTargetCodes.length)return file.qaTargetCodes;
  const mapped=qaApipVariantTargetMap.get(key);if(mapped?.length)return mapped;
  const raw=String(file?.targetCode||file?.target_code||'').toUpperCase();
  return ['T1','T2','T3','T4'].includes(raw)?[raw]:[];
}
function qaApipFilesForItem(item,targetFilter='all'){
  if(!item)return [];
  const key=qaApipEvidenceKey(item.subCode,item.paramId||`${item.subCode}.${item.paramNo}`,item.grade);
  const files=qaApipEvidenceIndex.get(key)||[];const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  return files.filter(file=>{const codes=qaApipFileTargetCodes(file);const inScope=codes.some(code=>allowed.has(code));return inScope&&(targetFilter==='all'||codes.includes(String(targetFilter).toUpperCase()));});
}
function qaApipFileSyncLabel(file){
  const status=String(file?.syncStatus||file?.sync_status||'pending').toLowerCase();
  if(status==='done')return {label:'Drive tersinkron',className:'is-synced'};
  if(status==='retrying'||status==='error'||status==='failed')return {label:'Drive perlu retry',className:'is-retry'};
  return {label:'Drive menunggu',className:'is-pending'};
}
async function loadQaApipData(row){
  const requestOpdId=String(row.id),requestYear=String(currentYear);
  const [qaData,evidenceData]=await Promise.all([
    callServerWithRetry('getQaApipData',{opdId:row.id,year:currentYear},2),
    callServerWithRetry('getWorkbookEvidenceFiles',{opdId:row.id,year:currentYear},2)
  ]);
  // Responses from closed/switching modals must never contaminate a new OPD.
  if(!qaApipCurrentRow||String(qaApipCurrentRow.id)!==requestOpdId||String(currentYear)!==requestYear)return null;
  qaApipStateMap=new Map();
  (Array.isArray(qaData?.items)?qaData.items:[]).forEach(saved=>{
    const item=qaApipMasterIndex.get(qaApipLocationKey(saved.subunsur,saved.paramId,saved.grade,saved.itemNo));
    if(item)qaApipSetState(item.id,qaApipNormalizeState(saved));
  });
  qaApipExtraItems=new Map();
  (Array.isArray(qaData?.fileReviews)?qaData.fileReviews:[]).forEach(review=>{
    const uid=String(review.uploadId||'');if(uid)qaApipSetState('QA-FILE-'+uid,qaApipNormalizeState(review));
  });
  qaApipIndexEvidence(evidenceData?.files||[]);
  return {qaData,evidenceData};
}
function qaApipMetrics(items){
  const list=Array.isArray(items)?items:[];let evaluated=0,na=0,pending=0,pass=0,partial=0,fail=0,sum=0;
  list.forEach(it=>{
    const st=qaApipGetState(it.id);const score=qaApipToScore(st);
    if(st.availability==='N/A'){na++;return;}
    if(score===null||score===undefined){pending++;return;}
    evaluated++;sum+=score;if(score===1)pass++;else if(score===0.5)partial++;else fail++;
  });
  const total=list.length;const percentage=evaluated?Math.round((sum/evaluated)*10000)/100:0;
  const completion=total?Math.round(((evaluated+na)/total)*10000)/100:0;
  return {total,checked:evaluated+na,evaluated,na,pending,pass,partial,fail,sum:Math.round(sum*10000)/10000,percentage,completion,status:completion>=100?'Selesai':(evaluated+na>0?'Proses':'Belum')};
}
function qaApipSummary(){return qaApipMetrics(qaApipMaster?.items||[]);}
// Hitung item rekap berdasarkan *file aktif* yang telah ditarik dari Struktur & Proses.
// Template QA 671 baris tetap utuh. Nilai QA yang filenya sudah dihapus tidak
// diperhitungkan dalam rekap aktif, tetapi data historisnya tetap tersimpan.
function qaApipVisibleEvidenceForScope(subCode='',isElement=false,paramId=''){
  const code=qaApipNormalizeSubCode(subCode),parameter=paramId?qaApipNormalizeParamId(paramId,code):'';
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  return qaApipEvidenceFiles.filter(file=>{
    if(!file.qaLocationValid)return false;
    if(!qaApipFileTargetCodes(file).some(target=>allowed.has(target)))return false;
    const fileCode=qaApipNormalizeSubCode(file.subunsur);
    if(code&&!(isElement?(fileCode===code||fileCode.startsWith(code+'.')):fileCode===code))return false;
    return !parameter||qaApipNormalizeParamId(file.paramId,fileCode)===parameter;
  });
}
// One QA assessment per active physical upload, including extra KK3.4 parameters
// and evidence beyond the available Excel template slots.
function qaApipLiveItemMetrics(items,actualFileTotal=null,scope=null){
  const list=Array.isArray(items)?items:[];
  let files=qaApipVisibleEvidenceForScope();
  if(scope?.subCode){
    files=qaApipVisibleEvidenceForScope(scope.subCode,Boolean(scope.isElement),scope.paramId||'');
  }else if(!scope?.all){
    const validKeys=new Set(list.map(item=>qaApipEvidenceKey(item.subCode,item.paramId,item.grade)));
    files=files.filter(file=>validKeys.has(qaApipEvidenceKey(file.subunsur,file.paramId,file.grade)));
  }
  if(scope?.grade)files=files.filter(file=>file.grade===scope.grade);
  const gradeItems=new Map();
  for(const item of list){
    const key=qaApipEvidenceKey(item.subCode,item.paramId,item.grade);
    if(!gradeItems.has(key))gradeItems.set(key,[]);
    gradeItems.get(key).push(item);
  }
  const byGrade=new Map();
  for(const file of files){
    const key=qaApipEvidenceKey(file.subunsur,file.paramId,file.grade);
    if(!byGrade.has(key))byGrade.set(key,[]);
    byGrade.get(key).push(file);
  }
  const activeItems=[];
  for(const [key,sourceFiles] of byGrade){
    const assigned=qaApipReviewAssignments(gradeItems.get(key)||[],sourceFiles.filter(file=>Boolean(file.uploadId)));
    assigned.forEach(x=>{if(x.item)activeItems.push(x.item);});
  }
  const metrics=qaApipMetrics(activeItems);
  // The source API is the single authority for count: do not count an upload
  // multiple times when a shared variant appears in several KK target scopes.
  const total=files.length;
  const pending=Math.max(0,total-metrics.evaluated-metrics.na);
  const completion=total?Math.round(((metrics.evaluated+metrics.na)/total)*10000)/100:0;
  return {...metrics,total,pending,completion,templateTotal:list.length,
    status:total&&completion===100?'Selesai':metrics.checked?'Proses':'Belum'};
}
function qaApipLiveSummary(){
  const live=qaApipLiveItemMetrics(qaApipMaster?.items||[],null,{all:true});
  // Hasil QA APIP = total nilai QA dibagi seluruh FILE EVIDENCE AKTIF yang
  // sesuai target OPD/tahun, bukan hanya file yang sudah diberi nilai.
  // N/A dan belum dinilai tetap masuk penyebut dan menyumbang nilai nol.
  // Perhitungan Grade/Level tetap menggunakan qaApipLiveItemMetrics aslinya.
  const percentage=live.total
    ? Math.round(Math.min(live.total,Math.max(0,live.sum))/live.total*10000)/100 : 0;
  return {...live,percentage};
}

function updateQaApipTableSummary(row,summary){
  const s=summary||row?.qaApipSummary||{};const el=document.querySelector(`.qa-apip-table-summary[data-id="${CSS.escape(String(row?.id||''))}"]`);
  if(el)el.innerHTML=`${Number(s.percentage||0).toFixed(2)}%<small>${Number((s.checked ?? ((Number(s.evaluated)||0)+(Number(s.na)||0))) || 0)}/${Number(s.total??0)} file QA · ${Number(s.evidenceFiles||0)} sumber</small>`;
}
function qaApipTargetCounts(row=qaApipCurrentRow){
  const allowed=new Set(assessmentAllowedTargets(row||''));const out={T1:0,T2:0,T3:0,T4:0};qaApipEvidenceFiles.forEach(f=>qaApipFileTargetCodes(f).forEach(code=>{if(allowed.has(code)&&Object.prototype.hasOwnProperty.call(out,code))out[code]++;}));return out;
}
function qaApipUpdateModalSummary(row){
  const s=qaApipSummary(),live=qaApipLiveSummary();const allowed=assessmentAllowedTargets(row||'');const targets=qaApipTargetCounts(row);const ev=qaApipVisibleEvidenceForScope().length;
  const unmapped=qaApipEvidenceUnmapped.length;
  const wrongScope=qaApipEvidenceFiles.filter(f=>f.qaLocationValid&&f.qaTargetCodes?.length&&!f.qaTargetCodes.some(t=>allowed.includes(t))).length;
  const missing=Math.max(0,qaApipEvidenceFiles.length-ev);
  const el=document.getElementById('qaApipSummary');if(!el)return;
  // Total source files are present in QA, but ONLY valid target/grade files
  // contribute to the official QA score. Wrong-scope files remain traceable.
  el.innerHTML=`<div class="qa-summary-card qa-summary-result"><span>Hasil QA APIP</span><strong>${live.percentage.toFixed(2)}%</strong><small>Σ nilai ${live.sum.toLocaleString('id-ID',{maximumFractionDigits:2})} ÷ ${live.total} file wajib QA × 100% (belum dinilai dan N/A = 0)</small></div><div class="qa-summary-card"><span>Seluruh File dari Evidence</span><strong>${qaApipEvidenceFiles.length}</strong><small>${ev} siap QA · ${missing} perlu koreksi pemetaan · ${s.total} butir template lama</small></div><div class="qa-summary-card"><span>Progres Evaluasi</span><strong>${live.completion.toFixed(2)}%</strong><small>${live.checked}/${live.total} file sesuai target, termasuk N/A</small></div><div class="qa-summary-card"><span>Nilai Item</span><strong>${live.pass} / ${live.partial} / ${live.fail}</strong><small>Memenuhi / sebagian / tidak memenuhi</small></div><div class="qa-summary-card"><span>File Sumber Terdata di QA</span><strong>${qaApipEvidenceFiles.length} / ${qaApipSourceFilesCount}</strong><small>${ev} sesuai target · ${unmapped} metadata perlu pemeriksaan · ${wrongScope} di luar cakupan akun; file tetap dapat ditelusuri</small></div><div class="qa-summary-card"><span>Target untuk Penilaian</span><strong>${allowed.map(code=>`${code} ${targets[code]}`).join(' · ')}</strong><small>${allowed.map(code=>assessmentTargetLabel(code)).join(' · ')}</small></div>`;
  const enriched={...live,evidenceFiles:qaApipEvidenceFiles.length,scopeFiles:ev,unmappedFiles:missing};updateQaApipTableSummary(row,enriched);if(row)row.qaApipSummary=enriched;
}
function renderQaApipPetunjuk(){
  const info=qaApipMaster?.petunjuk?.fields||{};
  return `<div class="qa-sheet-head"><div><div class="qa-kicker">PETUNJUK TEMPLATE EXCEL</div><h4>Kertas Kerja Penjaminan Kualitas / Quality Assurance APIP</h4><p>Tampilan, struktur parameter, alur penilaian, dan perhitungan memakai template <b>Template_Penjaminan_Kualitas_QA_APIP_KAWAL_SPIP.xlsx</b>. Tahun aktif: <b>${escapeHtml(String(currentYear))}</b> · OPD: <b>${escapeHtml(String(qaApipCurrentRow?.opd||''))}</b>.</p></div></div><div class="qa-workbook-note"><b>1. Sumber evidence.</b> Unggah, ganti, dan hapus dokumen hanya dari kolom <b>Evidence Struktur dan Proses</b>. QA APIP menarik dokumen yang cocok secara otomatis dan hanya menampilkan tautan baca-saja; tidak ada tab atau tempat upload evidence kedua.</div><div class="qa-instruction-table-wrap"><table class="qa-instruction-table"><thead><tr><th>No.</th><th>Bagian template</th><th>Aturan di aplikasi</th></tr></thead><tbody><tr><td>1</td><td>KK Penjaminan Kualitas</td><td>671 item penilaian. Kode subunsur, parameter, Grade A–E, tahapan, kriteria, fokus, dan nomor item berasal dari template QA; Nama Evidence yang Disarankan diambil dari kolom L workbook KK3.1–KK3.4 sesuai target dan level. Satu kartu per parameter, Grade dipisah menurut Level. Butir template baru ditampilkan setelah file pada Grade terkait tersedia. Jika file melebihi jumlah slot butir asli, setiap kelebihan file memperoleh butir penilaian tersendiri yang disimpan per uploadId; 671 baris template asli tidak berubah. Parameter KK3.4 yang tidak ada dalam template menggunakan butir QA per file yang tersimpan terpisah berdasarkan uploadId, sehingga tidak mengubah 671 nomor baris asli.</td></tr><tr><td>2</td><td>Tarikan file evidence (kolom K)</td><td>File ditautkan berdasarkan kode subunsur, kode parameter lengkap, Grade, dan target T1–T4. Lampiran hanya muncul pada Grade/Level asalnya, sekali per file per Grade, dengan label target T1–T4 sesuai cakupan akun. Hanya file aktif yang tersimpan di sistem evidence yang ditarik. Target dipilih menurut akun OPD: umum T1; BPKAD T1/T2/T3; Inspektorat T1/T4.</td></tr><tr><td>3</td><td>Kolom L–Q</td><td>Pilih Ketersediaan (Ada/Tidak Ada/N/A), isi Identitas Dokumen, Keabsahan, Periode Sesuai, Substansi terhadap Kriteria, dan Catatan QA APIP.</td></tr><tr><td>4</td><td>Kolom R–S</td><td>Nilai dan kesimpulan dihitung otomatis: kosong/N/A = tanpa nilai; Tidak Ada = 0; Tidak Sesuai = 0; Ya + Ya + Sesuai = 1; kombinasi lain yang sudah dinilai = 0,5.</td></tr><tr><td>5</td><td>Rekap Parameter & Rekap Unsur</td><td>Jumlah item pada Rekap Parameter/Unsur dihitung dari file evidence aktif per parameter dan subunsur, bukan seluruh slot template. Persentase Grade untuk penentuan Level tetap mengikuti penilaian asli. Khusus Hasil QA APIP keseluruhan, penyebutnya seluruh file aktif dalam cakupan OPD (termasuk yang belum dinilai dan N/A, masing-masing berbobot nol). Level indikatif memeriksa Grade E→D→C→B→A dengan ambang ${Math.round(Number(qaApipMaster?.gradeThreshold??1)*100)}%.</td></tr><tr><td>6</td><td>Ekspor Excel</td><td>Mengunduh empat sheet template asli beserta sheet kelima "Evidence per File" yang mencatat setiap upload dan penilaian QA secara individual. Rumus asli pada kolom R, S, U dan formula rekap dipertahankan untuk dihitung kembali ketika file dibuka di Excel.</td></tr></tbody></table></div><div class="qa-formula-box"><b>Catatan sumber:</b> File tidak ditemukan bila belum diunggah pada Evidence Struktur & Proses untuk kombinasi subunsur/parameter/grade terkait. Pastikan dokumen ditempatkan pada target KK3.1–KK3.4 yang benar. Data QA disimpan terpisah per OPD dan tahun; rekap satu OPD tidak tercampur dengan OPD lain.</div>`;
}
function qaApipSelect(field,value,options,label){
  return `<label class="qa-input-label"><span>${escapeHtml(label)}</span><select data-qa-field="${field}" aria-label="${escapeHtml(label)}"><option value="">— Pilih —</option>${options.map(o=>`<option value="${escapeHtml(o)}" ${String(value||'')===o?'selected':''}>${escapeHtml(o)}</option>`).join('')}</select></label>`;
}
function qaApipFilesAtGrade(parameterItems,targetFilter=qaApipFilters.target){
  const items=(Array.isArray(parameterItems)?parameterItems:[parameterItems]).filter(Boolean);
  if(!items.length)return [];
  const unique=new Map(),grade=String(items[0].grade||'').toUpperCase();
  for(const item of items){
    if(String(item.grade||'').toUpperCase()!==grade)continue;
    for(const file of qaApipFilesForItem(item,targetFilter)){
      if(String(file.grade||'').toUpperCase()!==grade)continue;
      const id=String(file.uploadId||file.r2Key||file.url||'');
      if(id&&!unique.has(id))unique.set(id,file);
    }
  }
  return [...unique.values()].sort((a,b)=>Number(a.createdAt||0)-Number(b.createdAt||0)||String(a.uploadId||'').localeCompare(String(b.uploadId||'')));
}
function qaApipExtraItem(file,gradeItems){
  const uid=String(file.uploadId||file.upload_id||'');
  if(!uid)return null;
  const id='QA-FILE-'+uid;
  const source=gradeItems?.[0]||{};
  const item={...source,id,subCode:file.subunsur,paramId:file.paramId,grade:file.grade,
    itemNo:0,sourceRow:null,extraFileReview:true,fileUploadId:uid};
  qaApipExtraItems.set(id,item);
  return item;
}
function qaApipReviewAssignments(gradeItems,files){
  const slots=[...(gradeItems||[])].sort((a,b)=>Number(a.itemNo||0)-Number(b.itemNo||0));
  const boundByFile=new Map(),free=[];
  for(const item of slots){
    const state=qaApipGetState(item.id),id=String(state.fileUploadId||'');
    if(id)boundByFile.set(id,item);else free.push(item);
  }
  // Legacy (pre-file linkage) assessments are offered for review first, never deleted.
  free.sort((a,b)=>{
    const filled=i=>{const st=qaApipGetState(i.id);return Boolean(st.availability||st.identityDoc||st.note||st.validity||st.periodOk||st.substance);};
    return Number(filled(b))-Number(filled(a))||Number(a.itemNo)-Number(b.itemNo);
  });
  return files.map(file=>{
    const uid=String(file.uploadId||'');
    const bound=boundByFile.get(uid);
    // Existing independent reviews must stay bound to their original uploadId
    // even if another file gets deleted and frees a historical template slot.
    const retainedExtra=uid&&qaApipStateMap.has('QA-FILE-'+uid)?qaApipExtraItem(file,slots):null;
    const item=bound||retainedExtra||free.shift()||qaApipExtraItem(file,slots);
    return {file,item,legacy:Boolean(item&&!bound&&!item?.extraFileReview&&(qaApipGetState(item.id).availability||qaApipGetState(item.id).identityDoc||qaApipGetState(item.id).note))};
  });
}
// Source-of-truth KK3.1–KK3.4 metadata. This follows the exact evidenceKey,
// not the older QA template's generic 43-parameter wording.
function qaApipSourceMetadata(file){
  const key=String(file?.evidenceKey||'').trim().toUpperCase();
  const grade=String(file?.grade||'').trim().toUpperCase();
  let matched=null,source=null;
  for(const group of (workbookEvidenceMaster?.mergedEvidence?.groups||[])){
    const variant=(group.variants||[]).find(v=>String(v.variantKey||'').trim().toUpperCase()===key);
    if(variant){matched={group,variant};source=variant.grades?.[grade];break;}
  }
  // Older files may have the parameter/grade but lack an evidenceKey. Resolve
  // only if there is exactly one target candidate within the OPD's real scope.
  if(!matched){
    const targets=qaApipFileTargetCodes(file).filter(t=>assessmentAllowedTargets(qaApipCurrentRow||'').includes(t));
    const matches=[];
    for(const target of (workbookEvidenceMaster?.targets||[])){
      if(!targets.includes(String(target.code||'').toUpperCase()))continue;
      for(const p of (target.parameters||[])){
        if(qaApipNormalizeSubCode(p.subCode)===String(file.subunsur||'')&&qaApipNormalizeParamId(p.paramId,p.subCode)===String(file.paramId||''))
          matches.push({target:String(target.code),p});
      }
    }
    if(matches.length===1){const m=matches[0];return {targets:[m.target],unsur:String(file.subunsur||'').split('.')[0],subunsur:m.p.subunsur||'',parameter:m.p.uraianParameter||'',...((m.p.grades||{})[grade]||{})};}
    return null;
  }
  if(!source)return null;
  return {targets:(matched.variant.targets||[]),unsur:String(matched.group.subCode||'').split('.')[0],subunsur:matched.group.subunsur||'',
    parameter:matched.variant.uraianParameter||'',...source};
}
function qaApipActualEvidenceCriterion(file){
  const source=qaApipSourceMetadata(file);if(!source)return '';
  const grade=String(file?.grade||'').trim().toUpperCase();
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const label=(source.targets||[]).filter(t=>allowed.has(t)).map(t=>QA_APIP_TARGET_LABEL[t]||t).join(' / ');
  return `<div class="qa-file-source-criterion"><b>Kriteria terbaru ${escapeHtml(label||'KK3.x')} · Level ${QA_APIP_GRADE_ORDER.indexOf(grade)+1} / Grade ${escapeHtml(grade)}</b><p>${escapeHtml(String(source.kriteria||'').trim()||'Mengikuti kriteria parameter dan Grade pada KK sumber terbaru.')}</p><small><b>Parameter:</b> ${escapeHtml(source.parameter||file.paramId||'—')}</small></div>`;
}
function qaApipGradeSourceCriteria(item){
  const allowed=assessmentAllowedTargets(qaApipCurrentRow||'');
  const selected=qaApipFilters.target==='all'?allowed:allowed.filter(t=>t===qaApipFilters.target);
  const list=[];
  for(const target of (workbookEvidenceMaster?.targets||[])){
    if(!selected.includes(String(target.code||'').toUpperCase()))continue;
    const param=(target.parameters||[]).find(p=>qaApipNormalizeSubCode(p.subCode)===item.subCode&&qaApipNormalizeParamId(p.paramId,p.subCode)===item.paramId);
    const data=param?.grades?.[item.grade];if(!data)continue;
    list.push({target:target.code,criteria:data.kriteria||'',stage:data.stage||''});
  }
  if(!list.length)return `<p>${escapeHtml(item.criteria||'')}</p>`;
  const entries=list.map(t=>`<div><b>${escapeHtml(QA_APIP_TARGET_LABEL[t.target]||t.target)}</b><p>${escapeHtml(t.criteria||'—')}</p></div>`).join('');
  return `<details class="qa-grade-new-criteria"><summary>Kriteria sesuai workbook KK terbaru (${list.length} target)</summary>${entries}</details>`;
}
function qaApipFileMarkup(parameterItems,{sourceOnly=false}={}){
  const items=(Array.isArray(parameterItems)?parameterItems:[parameterItems]).filter(Boolean);
  const item=items[0];if(!item)return '<div class="qa-file-empty">Parameter tidak ditemukan.</div>';
  const grade=String(item.grade||'').trim().toUpperCase(),level=QA_APIP_GRADE_ORDER.indexOf(grade)+1;
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const files=qaApipFilesAtGrade(items);
  if(!files.length)return `<div class="qa-file-empty qa-grade-file-empty"><span class="qa-no-file">Belum ada evidence pada Level ${level} / Grade ${escapeHtml(grade)}.</span><small>Butir QA tidak ditampilkan sebelum file diunggah ke Evidence Struktur &amp; Proses pada parameter dan level ini.</small></div>`;
  const eyeSvg='<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#334155" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.7-7 10-7 10 7 10 7-3.7 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
  // A source-only KK3.4 parameter still gets one independent QA review for every
  // physical evidence; the original template row count and workbook remain untouched.
  const assignments=qaApipReviewAssignments(sourceOnly?[]:items,files.filter(file=>Boolean(file.uploadId)));
  if(!sourceOnly)files.filter(file=>!file.uploadId).forEach(file=>assignments.push({file,item:null,legacy:false}));
  return `<div class="qa-merged-files qa-file-bound-list" data-qa-file-grade="${escapeHtml(grade)}"><div class="qa-merged-files-head"><b>Evidence Level ${level} / Grade ${escapeHtml(grade)}</b><span>${files.length} file · ${assignments.filter(x=>x.item).length} butir aktif</span></div>${assignments.map(({file,item:slot,legacy},index)=>{
    const name=qaApipFileName(file,index),sync=qaApipFileSyncLabel(file);
    const targets=qaApipFileTargetCodes(file).filter(code=>allowed.has(code)&&(qaApipFilters.target==='all'||qaApipFilters.target===code));
    const labels=[...new Set(targets)].map(code=>`<span class="qa-merged-target">${escapeHtml(assessmentTargetLabel(code))}</span>`).join('');
    const btn=file.uploadId&&qaApipCurrentRow?.id?`<button type="button" class="qa-preview-file-btn evidence-preview-btn" data-opd-id="${escapeHtml(String(qaApipCurrentRow.id))}" data-upload-id="${escapeHtml(String(file.uploadId))}" data-file-name="${escapeHtml(name)}" data-file-type="${escapeHtml(file.fileType||'application/octet-stream')}" title="Pratinjau tanpa mengunduh ${escapeHtml(name)}">${eyeSvg}<span>Pratinjau</span></button>`:'<span class="qa-preview-unavailable">Pratinjau belum tersedia</span>';
    const review=slot?`<div class="qa-file-review"><div class="qa-file-review-head"><strong>Penjaminan kualitas untuk file ini</strong><small>${slot.extraFileReview?'Butir tambahan khusus file (tersimpan terpisah dari template 671 butir)':`Butir ${Number(slot.itemNo)} · template Excel baris ${Number(slot.sourceRow)||'—'}`}${legacy?' · isian lama belum diikat ke file':''}</small></div>${qaApipGradeEditor(slot,String(file.uploadId||''),name)}</div>`:
      '<div class="qa-file-review-hint is-warning">File tanpa ID upload tidak dapat dinilai; periksa metadata file sumber.</div>';
    return `<article class="qa-merged-file qa-file-bound-card" data-qa-evidence-grade="${escapeHtml(grade)}" data-qa-upload-id="${escapeHtml(String(file.uploadId||''))}"><div class="qa-merged-file-main"><span class="qa-file-order">FILE ${index+1}</span><span class="qa-merged-file-name">${escapeHtml(name)}</span>${btn}</div><div class="qa-merged-file-meta"><span class="qa-merged-target qa-merged-grade-label">Level ${level} · Grade ${escapeHtml(grade)}</span>${labels}<span class="qa-drive-pill ${sync.className}">${escapeHtml(sync.label)}</span></div>${qaApipActualEvidenceCriterion(file)}${review}</article>`;
  }).join('')}<small class="qa-file-count">Sumber: Evidence Struktur &amp; Proses. Butir muncul hanya di bawah file aktual pada parameter dan Grade yang sama, tanpa upload ulang.</small></div>`;
}
function qaApipRecommendedEvidenceGroups(item){
  const master=workbookEvidenceMaster;const selected=qaApipFilters?.target||'all';const allowed=assessmentAllowedTargets(qaApipCurrentRow||'');
  const targetCodes=(selected==='all'?allowed:allowed.filter(code=>code===selected));
  const result=[];
  for(const code of targetCodes){
    const target=(master?.targets||[]).find(t=>String(t.code)===String(code));if(!target)continue;
    const param=(target.parameters||[]).find(p=>String(p.subCode||'')===String(item?.subCode||'')&&String(p.paramId||'')===String(item?.paramId||''));
    const lines=param?.grades?.[String(item?.grade||'')]?.evidenceDisarankan;
    if(Array.isArray(lines)&&lines.length)result.push({code,label:`${code} · ${target.sheet||({'T1':'KK3.1','T2':'KK3.2','T3':'KK3.3','T4':'KK3.4'}[code]||code)}`,lines});
  }
  return result;
}
function qaApipRecommendedEvidenceMarkup(item){
  // Rekomendasi identik dari T1-T4 cukup satu kali, namun asal target tetap tercatat.
  const groups=qaApipRecommendedEvidenceGroups(item);
  if(!groups.length)return escapeHtml(item?.recommendedEvidence||'—');
  const unique=new Map();
  groups.forEach(group=>{
    const lines=(group.lines||[]).map(x=>String(x).trim()).filter(Boolean);
    const key=JSON.stringify(lines);
    if(!unique.has(key))unique.set(key,{labels:[],lines});
    unique.get(key).labels.push(group.label);
  });
  return [...unique.values()].map(group=>`<div class="qa-suggested-group"><b>${escapeHtml(group.labels.join(' · '))}</b><ul>${group.lines.map(line=>`<li>${escapeHtml(line)}</li>`).join('')}</ul></div>`).join('');
}
function qaApipRecommendedEvidenceSearchText(item){
  const groups=qaApipRecommendedEvidenceGroups(item);
  return groups.length?groups.flatMap(g=>[g.label,...g.lines]).join(' '):String(item?.recommendedEvidence||'');
}
function qaApipFilteredItems(){
  let list=qaApipMaster?.items||[];const f=qaApipFilters;
  if(f.subCode!=='all')list=list.filter(x=>x.subCode===f.subCode);
  if(f.grade!=='all')list=list.filter(x=>x.grade===f.grade);
  // Filter target harus mengikuti parameter yang benar-benar ada di sheet KK3.1–KK3.4.
  if(f.target!=='all'){
    const masterTarget=(workbookEvidenceMaster?.targets||[]).find(t=>String(t.code||'').toUpperCase()===String(f.target).toUpperCase());
    if(masterTarget){const valid=new Set((masterTarget.parameters||[]).map(p=>`${qaApipNormalizeSubCode(p.subCode)}|${qaApipNormalizeParamId(p.paramId,p.subCode)}`));list=list.filter(x=>valid.has(`${x.subCode}|${x.paramId}`));}
  }
  if(f.search.trim()){
    const q=f.search.trim().toLocaleLowerCase('id');
    list=list.filter(x=>[x.id,x.subCode,x.subunsur,x.paramNo,x.parameter,x.grade,x.stage,x.criteria,x.focus,x.itemNo,x.recommendedEvidence,qaApipRecommendedEvidenceSearchText(x)].some(v=>String(v??'').toLocaleLowerCase('id').includes(q)));
  }
  return list;
}
function qaApipGroupedParameters(items){
  const groups=new Map();
  (items||[]).forEach(item=>{
    const key=`${item.subCode}|${item.paramId}`;
    if(!groups.has(key))groups.set(key,{key,first:item,items:[],grades:new Map(),gradeRefs:new Map(),sourceOnly:false});
    const group=groups.get(key);group.items.push(item);
    if(!group.grades.has(item.grade))group.grades.set(item.grade,[]);
    group.grades.get(item.grade).push(item);
  });
  // Parameter KK3.4 beyond the 43 template parameters remain source-derived.
  // Their independent QA reviews are keyed by the real upload ID, never by
  // inventing template row numbers that would collide with the original 671.
  const originalKeys=new Set((qaApipMaster?.items||[]).map(item=>`${item.subCode}|${item.paramId}`));
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const f=qaApipFilters;const q=f.search.trim().toLocaleLowerCase('id');
  for(const target of (workbookEvidenceMaster?.targets||[])){
    const code=String(target.code||'').toUpperCase();
    if(!allowed.has(code)||(f.target!=='all'&&code!==f.target))continue;
    for(const p of (target.parameters||[])){
      const subCode=qaApipNormalizeSubCode(p.subCode);const paramId=qaApipNormalizeParamId(p.paramId,subCode);const key=`${subCode}|${paramId}`;
      if(originalKeys.has(key)||(f.subCode!=='all'&&f.subCode!==subCode))continue;
      for(const [grade,data] of Object.entries(p.grades||{})){
        if(!QA_APIP_GRADE_ORDER.includes(grade)||(f.grade!=='all'&&f.grade!==grade))continue;
        const evidence=Array.isArray(data.evidenceDisarankan)?data.evidenceDisarankan:[];
        const text=[subCode,paramId,p.subunsur,p.uraianParameter,grade,data.stage,data.kriteria,data.penjelasan,...evidence].join(' ').toLocaleLowerCase('id');
        if(q&&!text.includes(q))continue;
        if(!groups.has(key))groups.set(key,{
          key,first:{subCode,paramId,subunsur:p.subunsur||'',parameter:p.uraianParameter||'Parameter khusus '+code},
          items:[],grades:new Map(),gradeRefs:new Map(),sourceOnly:true,sourceTarget:code
        });
        const group=groups.get(key);
        if(!group.grades.has(grade))group.grades.set(grade,[]);
        if(!group.gradeRefs.has(grade))group.gradeRefs.set(grade,{
          subCode,paramId,grade,subunsur:p.subunsur||'',parameter:p.uraianParameter||'',
          stage:data.stage||'',criteria:data.kriteria||'',focus:data.penjelasan||'',recommendedEvidence:evidence.join('\n')
        });
      }
    }
  }
  return [...groups.values()].sort((a,b)=>a.key.localeCompare(b.key,'id',{numeric:true}));
}
function qaApipLiveParameterSource(subCode,paramId){
  // Read the latest KK3.1–KK3.4 master, not the historical QA template
  // headings. Never merge a target outside the current account scope.
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const targetFilter=String(qaApipFilters.target||'all').toUpperCase();
  const list=[];
  for(const target of (workbookEvidenceMaster?.targets||[])){
    const code=String(target.code||'').toUpperCase();
    if(!allowed.has(code)||(targetFilter!=='ALL'&&targetFilter!==code))continue;
    const found=(target.parameters||[]).find(p=>qaApipNormalizeSubCode(p.subCode)===subCode&&qaApipNormalizeParamId(p.paramId,p.subCode)===paramId);
    if(found)list.push({code,subunsur:String(found.subunsur||''),parameter:String(found.uraianParameter||'')});
  }
  return list;
}
function qaApipLiveParameterHeading(subCode,paramId){
  const list=qaApipLiveParameterSource(subCode,paramId);
  if(!list.length)return '';
  const labels=list.map(x=>QA_APIP_TARGET_LABEL[x.code]||x.code).join(' / ');
  const titles=[...new Set(list.map(x=>x.parameter.trim()).filter(Boolean))];
  const subs=[...new Set(list.map(x=>x.subunsur.trim()).filter(Boolean))];
  return `<div class="qa-current-source-heading"><span>MASTER EVIDENCE TERBARU · ${escapeHtml(labels)}</span><p><b>Subunsur:</b> ${escapeHtml(subs.join(' / ')||subCode)}</p><p><b>Parameter ${escapeHtml(paramId)}:</b> ${escapeHtml(titles.join(' / ')||'Mengikuti workbook KK terbaru')}</p></div>`;
}
function qaApipGradeEditor(item,fileUploadId="",fileName=""){
  // Seluruh butir asli tetap menggunakan 671 ID historisnya. File melebihi
  // kapasitas slot memakai ID QA-FILE-uploadId tersendiri.
  const st=qaApipGetState(item.id);const score=qaApipToScore(st);const conclusion=qaApipConclusion(st,score);
  return `<div class="qa-item-row qa-merged-evaluation-item" data-qa-item="${escapeHtml(item.id)}" data-qa-upload-id="${escapeHtml(fileUploadId)}"><div class="qa-merged-evaluation-title"><b>${item.extraFileReview?'Butir QA per file':`Butir ${Number(item.itemNo)||1}`}</b><small>${item.extraFileReview?'Tambahan di luar slot Excel · tidak mengubah 671 butir':`Baris ${Number(item.sourceRow)||'—'} pada template Excel`}</small><div class="qa-merged-evaluation-result"><span>Nilai: <strong data-qa-score>${score===null?'—':score.toLocaleString('id-ID',{maximumFractionDigits:1})}</strong></span><span class="qa-conclusion-badge" data-qa-conclusion>${escapeHtml(conclusion)}</span></div></div><div class="qa-merged-evaluation-grid">${qaApipSelect('availability',st.availability,['Ada','Tidak Ada','N/A'],'Ketersediaan')}<label class="qa-input-label qa-merged-identity"><span>Identitas dokumen yang diperiksa</span><input type="text" data-qa-field="identityDoc" maxlength="500" value="${escapeHtml(st.identityDoc||'')}" placeholder="Judul, nomor, tanggal" /></label>${qaApipSelect('validity',st.validity,['Ya','Tidak'],'Keabsahan')}${qaApipSelect('periodOk',st.periodOk,['Ya','Tidak'],'Periode')}${qaApipSelect('substance',st.substance,['Sesuai','Sebagian','Tidak Sesuai'],'Substansi')}<label class="qa-input-label qa-merged-note"><span>Catatan QA / alasan N/A</span><textarea data-qa-field="note" rows="2" maxlength="1000" placeholder="Catatan penjamin kualitas">${escapeHtml(st.note||'')}</textarea></label></div></div>`;
}
function renderQaApipChecklist(){
  const all=qaApipMaster?.items||[];const allowedTargets=assessmentAllowedTargets(qaApipCurrentRow||'');if(qaApipFilters.target!=='all'&&!allowedTargets.includes(qaApipFilters.target))qaApipFilters.target='all';const filtered=qaApipFilteredItems();const groups=qaApipGroupedParameters(filtered);
  const pages=Math.max(1,Math.ceil(groups.length/QA_APIP_PARAMETER_PAGE_SIZE));
  qaApipFilters.page=Math.max(0,Math.min(qaApipFilters.page,pages-1));
  const start=qaApipFilters.page*QA_APIP_PARAMETER_PAGE_SIZE;const pageGroups=groups.slice(start,start+QA_APIP_PARAMETER_PAGE_SIZE);
  const s=qaApipLiveSummary();const codes=[...new Map(all.map(x=>[x.subCode,x.subunsur])).entries()];
  const targetOptions=allowedTargets.map(code=>`<option value="${code}" ${qaApipFilters.target===code?'selected':''}>${escapeHtml(assessmentTargetLabel(code))}</option>`).join('');
  let html=`<div class="qa-sheet-head"><div><div class="qa-kicker">KK PENJAMINAN KUALITAS · EVIDENCE TERGABUNG</div><h4>Form Penjaminan Kualitas / Quality Assurance APIP</h4><p>${escapeHtml(assessmentScopeDescription(qaApipCurrentRow))} Satu parameter tetap satu kartu. Di dalamnya, setiap Grade A–E menampilkan evidence yang diunggah khusus pada Grade tersebut, berdampingan dengan rekomendasi Grade yang sama. File dapat dipratinjau tanpa unduhan otomatis; tidak perlu upload ulang pada QA APIP.</p></div><div class="qa-param-score-box"><span>Hasil QA APIP</span><strong>${s.percentage.toFixed(2)}%</strong><small>${s.evaluated}/${s.total} file dinilai · ${s.na} N/A · ${s.pending} belum dinilai</small></div></div><div class="qa-apip-filter-bar"><label><span>Cari kode / parameter / evidence</span><input id="qaApipSearch" type="search" placeholder="Mis. 3.1, risiko, dokumen..." value="${escapeHtml(qaApipFilters.search)}"></label><label><span>Subunsur</span><select id="qaApipSubFilter"><option value="all">Semua subunsur</option>${codes.map(([code,name])=>`<option value="${escapeHtml(code)}" ${qaApipFilters.subCode===code?'selected':''}>${escapeHtml(code)} — ${escapeHtml(name)}</option>`).join('')}</select></label><label><span>Grade</span><select id="qaApipGradeFilter"><option value="all">Semua Grade</option>${QA_APIP_GRADE_ORDER.slice().reverse().map(g=>`<option value="${g}" ${qaApipFilters.grade===g?'selected':''}>Grade ${g}</option>`).join('')}</select></label><label><span>Target sumber evidence</span><select id="qaApipTargetFilter"><option value="all" ${qaApipFilters.target==='all'?'selected':''}>Semua target yang berlaku</option>${targetOptions}</select></label><div class="qa-apip-filter-count"><b>${groups.length.toLocaleString('id-ID')} parameter</b><span>${filtered.length} butir template</span><small>Setiap butir pemeriksaan muncul di bawah file terunggah yang sesuai.</small></div></div><div class="qa-merged-parameters">`;
  if(qaApipSourceFilesCount!==qaApipVisibleEvidenceForScope().length){
    const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
    const rejected=qaApipEvidenceFiles.filter(f=>!f.qaLocationValid||!f.qaTargetCodes?.some(t=>allowed.has(t)));
    const diagPages=Math.max(1,Math.ceil(rejected.length/QA_APIP_DIAGNOSTIC_PAGE_SIZE));
    qaApipDiagnosticPage=Math.max(0,Math.min(qaApipDiagnosticPage,diagPages-1));
    const diagStart=qaApipDiagnosticPage*QA_APIP_DIAGNOSTIC_PAGE_SIZE;
    html+=`<details class="qa-mapping-diagnostic" ${qaApipDiagnosticPage>0?'open':''}><summary><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-alert"/></svg> ${rejected.length} evidence belum sesuai target akun — seluruh file tetap terdata</summary><p><b>Perlu rekonsiliasi data:</b> file T2/KK3.2 tidak otomatis menjadi T1/KK3.1. Periksa target dan parameter sumber sebelum koreksi. File masih dapat dipratinjau dan tercantum di ekspor Excel, tetapi tidak masuk nilai QA yang salah target.</p><div class="qa-mapping-list">${rejected.slice(diagStart,diagStart+QA_APIP_DIAGNOSTIC_PAGE_SIZE).map(f=>`<div><b>${escapeHtml(qaApipFileName(f))}</b><span>${escapeHtml(f.evidenceKey||'tanpa key')} · ${escapeHtml(f.subunsur||'?')}/${escapeHtml(f.paramId||'?')} · Grade ${escapeHtml(f.grade||'?')} · ${escapeHtml((f.qaTargetCodes||[]).join(',')||'target tidak diketahui')} · ${escapeHtml(f.qaMappingWarning||'Target tidak berlaku untuk akun ini')}</span>${f.uploadId?`<button type="button" class="qa-preview-file-btn evidence-preview-btn" data-opd-id="${escapeHtml(String(qaApipCurrentRow.id))}" data-upload-id="${escapeHtml(String(f.uploadId))}" data-file-name="${escapeHtml(qaApipFileName(f))}" data-file-type="${escapeHtml(f.fileType||'application/octet-stream')}">Pratinjau</button>`:''}</div>`).join('')}</div><div class="qa-diagnostic-pager"><span>${diagStart+1}–${Math.min(diagStart+QA_APIP_DIAGNOSTIC_PAGE_SIZE,rejected.length)} dari ${rejected.length} file</span><button type="button" data-qa-diagnostic="prev" ${qaApipDiagnosticPage===0?'disabled':''}>Sebelumnya</button><button type="button" data-qa-diagnostic="next" ${qaApipDiagnosticPage>=diagPages-1?'disabled':''}>Berikutnya</button></div></details>`;
  }
  pageGroups.forEach(group=>{
    const it=group.first;const sub=escapeHtml(it.subunsur||'');const name=escapeHtml(it.parameter||'');
    const gradeCount=group.grades.size;
    const m=qaApipLiveItemMetrics(group.items,null,{subCode:it.subCode,paramId:it.paramId});
    html+=`<section class="qa-merged-param-card" data-qa-parameter="${escapeHtml(group.key)}"><header class="qa-merged-param-head"><div><span class="qa-merged-param-code">PARAMETER ${escapeHtml(it.paramId)}</span><small>${escapeHtml(it.subCode)} · ${sub}</small><h5>${name}</h5>${qaApipLiveParameterHeading(it.subCode,it.paramId)}</div><div class="qa-merged-param-count"><b>${gradeCount} Grade</b><span>${group.items.length} butir penilaian</span><small>${group.sourceOnly?'Butir QA per file':m.checked+' sudah dinilai / N/A'}</small></div></header><div class="qa-merged-grades">`;
    for(const grade of QA_APIP_GRADE_ORDER.slice().reverse()){
      const gradeItems=group.grades.get(grade);if(!gradeItems)continue;
      const first=gradeItems[0]||group.gradeRefs.get(grade);if(!first)continue;
      const gm=qaApipLiveItemMetrics(gradeItems,null,{subCode:first.subCode,paramId:first.paramId,grade});
      html+=`<section class="qa-merged-grade" data-qa-grade="${escapeHtml(grade)}"><div class="qa-merged-grade-head"><span class="qa-grade-badge grade-${escapeHtml(grade)}">${escapeHtml(grade)}</span><div><b>Level ${QA_APIP_GRADE_ORDER.indexOf(grade)+1} · Grade ${escapeHtml(grade)} · ${escapeHtml(first.stage||'')}</b>${qaApipGradeSourceCriteria(first)}<small><strong>Fokus:</strong> ${escapeHtml(first.focus||'—')}</small></div><span class="qa-merged-grade-progress">${gm.checked}/${gm.total} butir diperiksa</span></div><div class="qa-merged-grade-evidence"><div class="qa-merged-evidence-panel"><h6>Evidence disarankan · Level ${QA_APIP_GRADE_ORDER.indexOf(grade)+1} / Grade ${escapeHtml(grade)}</h6><div class="qa-suggested">${qaApipRecommendedEvidenceMarkup(first)}</div></div><div class="qa-merged-evidence-panel qa-grade-uploaded"><h6>Evidence diunggah · Level ${QA_APIP_GRADE_ORDER.indexOf(grade)+1} / Grade ${escapeHtml(grade)}</h6>${qaApipFileMarkup(gradeItems.length?gradeItems:[first],{sourceOnly:group.sourceOnly})}</div></div>${group.sourceOnly?`<div class="qa-merged-source-note">Parameter khusus ${escapeHtml(group.sourceTarget||'KK')} mendapat satu butir QA per file, disimpan berdasarkan ID upload, tanpa mengubah 671 baris template lama.</div>`:''}</section>`;
    }
    html+='</div></section>';
  });
  if(!pageGroups.length)html+='<div class="qa-empty-filter">Tidak ada parameter yang sesuai pencarian/filter.</div>';
  html+=`</div><div class="qa-apip-pagination"><span>Menampilkan parameter ${groups.length?start+1:0}–${Math.min(start+QA_APIP_PARAMETER_PAGE_SIZE,groups.length)} dari ${groups.length} parameter · ${filtered.length} butir · halaman ${qaApipFilters.page+1}/${pages}</span><div><button type="button" class="qa-apip-page-btn" data-qa-page="prev" ${qaApipFilters.page<=0?'disabled':''}>← Sebelumnya</button><button type="button" class="qa-apip-page-btn" data-qa-page="next" ${qaApipFilters.page>=pages-1?'disabled':''}>Berikutnya →</button></div></div><div class="qa-formula-box"><b>Penilaian aman:</b> evidence ditampilkan satu kali pada Grade/Level asalnya dalam parameter yang sama, tidak dicampur ke Grade lain dan tidak diulang pada butir 1, 2, dan 3. Parameter KK3.4 tambahan mempunyai butir QA per file tanpa mengubah nomor butir template lama. Butir yang belum memiliki file tidak ditampilkan. Data historis dan susunan Excel 671 baris tetap tersimpan; butir yang belum terikat dapat dipasangkan ketika evidence terkait tersedia. Perubahan penilaian tersimpan otomatis seperti sebelumnya.</div>`;
  return html;
}
function qaApipGroupMetrics(items){
  const metrics=qaApipLiveItemMetrics(items);const grade={};
  QA_APIP_GRADE_ORDER.forEach(g=>{const gi=items.filter(x=>x.grade===g);const gm=qaApipLiveItemMetrics(gi);grade[g]={...gm,percent:gm.evaluated?gm.percentage:null,items:gm.total};});
  let level=0;
  QA_APIP_GRADE_ORDER.forEach((g,i)=>{if(level===i&&grade[g].percent!==null&&grade[g].percent+1e-8>=Number(qaApipMaster?.gradeThreshold??1)*100)level=i+1;});
  return {...metrics,grade,level};
}
function qaApipLevelNext(level,items){
  if(!items.length)return 'Tidak ada item';
  if(level>=5)return 'Seluruh Grade E–A terpenuhi';
  const next=QA_APIP_GRADE_ORDER[level];const gradeItems=items.filter(x=>x.grade===next);const m=qaApipLiveItemMetrics(gradeItems);
  if(!m.total)return `Belum ada evidence Grade ${next}`;
  const pending=m.pending;return pending?`Lengkapi penilaian ${pending} file Grade ${next}`:`Periksa pemenuhan Grade ${next}`;
}
function qaApipAdditionalSourceRekapRows(){
  // Rekap 43 parameter template tidak mencakup seluruh parameter KK3.4.
  // Parameter tambahan yang *sudah memiliki file* dicatat di rekap sebagai
  // dengan butir dinamis per file tanpa mengubah rumus dan nomor template.
  const templateKeys=new Set((qaApipMaster?.rekapParameters||[]).map(p=>
    `${qaApipNormalizeSubCode(p.subCode)}|${qaApipNormalizeParamId(p.paramId,p.subCode)}`));
  const grouped=new Map();
  for(const file of qaApipVisibleEvidenceForScope()){
    const subCode=qaApipNormalizeSubCode(file.subunsur);
    const paramId=qaApipNormalizeParamId(file.paramId,subCode);
    const key=`${subCode}|${paramId}`;
    if(templateKeys.has(key))continue;
    if(!grouped.has(key))grouped.set(key,{subCode,paramId,count:0});
    grouped.get(key).count++;
  }
  return [...grouped.values()].map(g=>{
    let meta=null;
    for(const target of (workbookEvidenceMaster?.targets||[])){
      const found=(target.parameters||[]).find(p=>
        qaApipNormalizeSubCode(p.subCode)===g.subCode&&
        qaApipNormalizeParamId(p.paramId,p.subCode)===g.paramId);
      if(found){meta=found;break;}
    }
    const p={no:'—',subCode:g.subCode,subunsur:meta?.subunsur||g.subCode,
      paramNo:g.paramId.split('.').pop(),paramId:g.paramId,parameterKey:`${g.subCode}|${g.paramId}`};
    const m=qaApipLiveItemMetrics([],null,{subCode:g.subCode,paramId:g.paramId});
    m.grade=Object.fromEntries(QA_APIP_GRADE_ORDER.map(grade=>{
      const gm=qaApipLiveItemMetrics([],null,{subCode:g.subCode,paramId:g.paramId,grade});
      return [grade,{...gm,percent:gm.evaluated?gm.percentage:null}];
    }));
    let level=0;
    QA_APIP_GRADE_ORDER.forEach((grade,i)=>{if(level===i&&m.grade[grade].percent!==null&&m.grade[grade].percent+1e-8>=Number(qaApipMaster?.gradeThreshold??1)*100)level=i+1;});
    m.level=level;
    return {p,items:[{parameter:meta?.uraianParameter||`Parameter ${g.paramId} (sumber evidence)`}],m,sourceOnly:true};
  }).sort((a,b)=>String(a.p.paramId).localeCompare(String(b.p.paramId),'id',{numeric:true}));
}
function renderQaApipRekapParameter(){
  const master=qaApipMaster?.rekapParameters||[];const rows=master.map(p=>{
    const items=(qaApipMaster.items||[]).filter(it=>it.parameterKey===p.parameterKey);const m=qaApipGroupMetrics(items);
    return {p,items,m};
  }).concat(qaApipAdditionalSourceRekapRows());
  const all=qaApipLiveSummary();
  return `<div class="qa-sheet-head"><div><div class="qa-kicker">REKAP PARAMETER · SHEET EXCEL 3</div><h4>Rekap Parameter</h4><p>43 parameter mengikuti susunan template, ditambah parameter KK3.4 yang memiliki butir QA dinamis per file. Kolom Jml Item menghitung file evidence aktif pada parameter dan Level/Grade terkait (bukan jumlah slot template). Nilai per Grade hanya berasal dari pemeriksaan file aktif; file tanpa penilaian masuk jumlah belum dinilai.</p></div><div class="qa-param-score-box"><span>Nilai QA APIP</span><strong>${all.percentage.toFixed(2)}%</strong><small>${all.evaluated}/${all.total} item dinilai</small></div></div><div class="qa-summary-table-wrap"><table><thead><tr><th>No</th><th class="qa-left">Kode Subunsur</th><th class="qa-left">Uraian Subunsur</th><th>No Par.</th><th class="qa-left">Uraian Parameter</th><th>Jml Item</th><th>N/A</th><th>Dinilai</th><th>Belum</th><th>% Grade E</th><th>% Grade D</th><th>% Grade C</th><th>% Grade B</th><th>% Grade A</th><th>% Pemenuhan Parameter</th><th>Grade Indikatif</th><th>Level</th><th>Grade Berikutnya</th></tr></thead><tbody>${rows.map(({p,items,m,sourceOnly})=>`<tr><td>${p.no}</td><td class="qa-left">${escapeHtml(p.subCode)}</td><td class="qa-left">${escapeHtml(p.subunsur)}</td><td>${p.paramNo}</td><td class="qa-left">${escapeHtml(items[0]?.parameter||p.paramId)}</td><td>${m.total}</td><td>${m.na}</td><td>${m.evaluated}</td><td>${m.pending}</td>${QA_APIP_GRADE_ORDER.map(g=>`<td>${m.grade[g].percent===null?'—':m.grade[g].percent.toFixed(2)+'%'}</td>`).join('')}<td>${m.evaluated?m.percentage.toFixed(2)+'%':'—'}</td><td><b>${m.level?QA_APIP_GRADE_ORDER[m.level-1]:'—'}</b></td><td>${m.level||0}</td><td class="qa-left">${escapeHtml(sourceOnly?'Butir QA per file (tidak mengubah 671 baris template)':qaApipLevelNext(m.level,items))}</td></tr>`).join('')}</tbody></table></div><div class="qa-formula-box">Urutan indikatif grade: E → D → C → B → A. Ambang yang dipakai adalah ${Math.round(Number(qaApipMaster?.gradeThreshold??1)*100)}%, mengikuti nilai awal pada template. Data tersimpan per OPD/tahun.</div>`;
}
function renderQaApipRekapUnsur(){
  const master=qaApipMaster?.rekapUnsur||[];const allItems=qaApipMaster?.items||[];
  const additional=qaApipAdditionalSourceRekapRows();
  const rows=master.map(u=>{
    const items=allItems.filter(it=>u.isElement?it.subCode.startsWith(u.code+'.'):it.subCode===u.code);const m=qaApipLiveItemMetrics(items,null,{subCode:u.code,isElement:u.isElement});
    const paramRows=(qaApipMaster.rekapParameters||[]).filter(p=>u.isElement?p.subCode.startsWith(u.code+'.'):p.subCode===u.code);
    const extraParams=additional.filter(({p})=>u.isElement?p.subCode.startsWith(u.code+'.'):p.subCode===u.code);
    const paramsWithLevel3=paramRows.filter(p=>{const its=allItems.filter(it=>it.parameterKey===p.parameterKey);return qaApipGroupMetrics(its).level>=3;}).length+extraParams.filter(x=>x.m.level>=3).length;
    const category=m.evaluated===0?'Belum dinilai':m.percentage>=80?'Tinggi':m.percentage>=60?'Cukup':m.percentage>=40?'Kurang':'Rendah';
    return {u,items,m,paramCount:paramRows.length+extraParams.length,paramsWithLevel3,category};
  });
  const overall=qaApipLiveSummary();
  return `<div class="qa-sheet-head"><div><div class="qa-kicker">REKAP UNSUR · SHEET EXCEL 4</div><h4>Rekap Unsur dan KPI QA APIP</h4><p>Jml Item Evidence dihitung otomatis dari file aktif di Evidence Struktur &amp; Proses, dikelompokkan menurut unsur dan subunsur. Parameter KK3.4 tambahan ikut dihitung dan setiap file mempunyai butir penilaian tersendiri.</p></div><div class="qa-param-score-box"><span>KPI QA APIP</span><strong>${overall.percentage.toFixed(2)}%</strong><small>Σ nilai / jumlah item bernilai numerik</small></div></div><div class="qa-summary-table-wrap"><table><thead><tr><th class="qa-left">Kode</th><th class="qa-left">Unsur / Subunsur</th><th>Jml Parameter</th><th>Jml Item Evidence</th><th>Item N/A</th><th>Item Dinilai</th><th>Σ Nilai</th><th>% Pemenuhan Dokumen</th><th>Parameter ≥ Level 3</th><th>Kategori</th><th>Progress</th></tr></thead><tbody>${rows.map(({u,items,m,paramCount,paramsWithLevel3,category})=>`<tr class="${u.isElement?'qa-unsur-row':''}"><td class="qa-left">${escapeHtml(u.code)}</td><td class="qa-left">${escapeHtml(u.name)}</td><td>${paramCount}</td><td>${m.total}</td><td>${m.na}</td><td>${m.evaluated}</td><td>${m.sum.toLocaleString('id-ID',{maximumFractionDigits:2})}</td><td>${m.evaluated?m.percentage.toFixed(2)+'%':'—'}</td><td>${paramsWithLevel3}/${paramCount}</td><td><span class="qa-category ${category.toLocaleLowerCase('id').replace(/[^a-z0-9]+/g,'-')}">${category}</span></td><td>${m.completion.toFixed(2)}%</td></tr>`).join('')}</tbody></table></div><div class="qa-formula-box"><b>Perhitungan KPI:</b> jumlah nilai numerik dibagi jumlah item dengan nilai numerik, dikali 100. Nilai kosong dan N/A dikecualikan dari penyebut, sesuai formula KPI pada template Excel.</div>`;
}
function qaApipReadStateFromRow(rowEl){
  const get=f=>rowEl.querySelector(`[data-qa-field="${f}"]`)?.value||'';
  return qaApipNormalizeState({availability:get('availability'),identityDoc:get('identityDoc'),validity:get('validity'),periodOk:get('periodOk'),substance:get('substance'),note:get('note'),updatedAt:Date.now()});
}
function qaApipUpdateItemRow(rowEl){
  if(!rowEl)return;const id=String(rowEl.dataset.qaItem||'');const item=qaApipExtraItems.get(id)||(qaApipMaster?.items||[]).find(x=>x.id===id);if(!item)return;
  const st=qaApipReadStateFromRow(rowEl);qaApipSetState(id,st);
  const score=rowEl.querySelector('[data-qa-score]');if(score)score.textContent=st.score===null?'—':st.score.toLocaleString('id-ID',{maximumFractionDigits:1});
  const conclusion=rowEl.querySelector('[data-qa-conclusion]');if(conclusion)conclusion.textContent=st.conclusion;
  qaApipUpdateModalSummary(qaApipCurrentRow);
}
async function saveQaApipChecklistFromDom(rowEl){
  if(!rowEl||!qaApipCurrentRow)return;
  const targetRow=qaApipCurrentRow;const targetYear=currentYear;const itemId=String(rowEl.dataset.qaItem||'');const item=qaApipExtraItems.get(itemId)||(qaApipMaster?.items||[]).find(x=>x.id===itemId);if(!item)return;
  const state=qaApipReadStateFromRow(rowEl);state.fileUploadId=String(rowEl.dataset.qaUploadId||'');qaApipSetState(itemId,state);qaApipUpdateModalSummary(targetRow);
  const params={opdId:targetRow.id,year:targetYear,subunsur:item.subCode,paramId:item.paramId,grade:item.grade,itemNo:item.itemNo,fileUploadId:state.fileUploadId,availability:state.availability,identityDoc:state.identityDoc,validity:state.validity,periodOk:state.periodOk,substance:state.substance,note:state.note,examinerName:''};
  const isSameContext=()=>Boolean(qaApipCurrentRow&&String(qaApipCurrentRow.id)===String(targetRow.id)&&String(currentYear)===String(targetYear));
  if(isSameContext())qaApipSetStatus('Menyimpan perubahan QA APIP...');
  try{
    const d=await callServerWithRetry(item.extraFileReview?'saveQaApipFileReview':'saveQaApipItem',params,3);
    if(d?.item&&isSameContext())qaApipSetState(itemId,qaApipNormalizeState(d.item));
    if(d?.summary){
      const enriched={...d.summary,evidenceFiles:Number(d.summary.evidenceFiles??targetRow.qaApipSummary?.evidenceFiles??0)};
      targetRow.qaApipSummary=enriched;targetRow.qaApip=d.summary.status||targetRow.qaApip;updateQaApipTableSummary(targetRow,enriched);
    }
    if(isSameContext()){qaApipUpdateModalSummary(qaApipCurrentRow);qaApipSetStatus('Perubahan QA APIP tersimpan otomatis.','success');}
  }catch(err){if(isSameContext())qaApipSetStatus('Gagal menyimpan QA APIP: '+(err.message||err),'error');}
}
function scheduleQaApipSave(rowEl){
  if(!rowEl)return;const key=String(rowEl.dataset.qaItem||'');clearTimeout(qaApipSaveTimers.get(key));
  qaApipPendingRows.set(key,rowEl);
  qaApipSaveTimers.set(key,setTimeout(()=>{qaApipSaveTimers.delete(key);qaApipPendingRows.delete(key);saveQaApipChecklistFromDom(rowEl);},550));
}
let qaApipRefreshPromise=null;
let qaApipRefreshPromiseKey='';
let qaApipRefreshTimer=null;
async function refreshQaApipEvidenceFiles(silent=false){
  if(!qaApipCurrentRow)return;
  const key=String(qaApipCurrentRow.id)+'|'+String(currentYear);
  // Deduplicate only within the same OPD/year. A request from an old
  // modal must not absorb the first refresh of a newly opened OPD.
  if(qaApipRefreshPromise&&qaApipRefreshPromiseKey===key)return qaApipRefreshPromise;
  const promise=refreshQaApipEvidenceFilesInner(silent).finally(()=>{
    if(qaApipRefreshPromise===promise){qaApipRefreshPromise=null;qaApipRefreshPromiseKey='';}
  });
  qaApipRefreshPromiseKey=key;
  qaApipRefreshPromise=promise;
  return promise;
}
function scheduleQaApipEvidenceRefresh(){
  if(qaApipRefreshTimer)return;
  qaApipRefreshTimer=setTimeout(()=>{
    qaApipRefreshTimer=null;
    if(!qaApipCurrentRow||!document.getElementById('qaApipModal')?.classList.contains('active'))return;
    if(document.hidden||isEditingFormField()||qaApipSaveTimers.size||qaApipRefreshPromise){
      scheduleQaApipEvidenceRefresh();
      return;
    }
    refreshQaApipEvidenceFiles(true).catch(()=>{});
  },1000+Math.random()*500);
}
async function refreshQaApipEvidenceFilesInner(silent=false){
  if(!qaApipCurrentRow)return;
  const rowId=String(qaApipCurrentRow.id),year=currentYear;
  try{
    const d=await callServerWithRetry('getWorkbookEvidenceFiles',{opdId:rowId,year},2);
    // Abaikan respons akun/tahun lama jika pengguna sudah pindah modal.
    if(!qaApipCurrentRow||String(qaApipCurrentRow.id)!==rowId||currentYear!==year)return;
    if(silent&&(isEditingFormField()||qaApipSaveTimers.size)){scheduleQaApipEvidenceRefresh();return;}
    qaApipIndexEvidence(d?.files||[]);
    qaApipExtraItems=new Map();
    qaApipUpdateModalSummary(qaApipCurrentRow);
    renderQaApipModal(); // Form, Rekap Parameter, dan Rekap Unsur memakai data terbaru.
    if(!silent)qaApipSetStatus('Tarikan Evidence Struktur & Proses diperbarui.','success');
  }catch(err){if(!silent)qaApipSetStatus('Tidak dapat memperbarui tarikan evidence: '+(err.message||err),'error');}
}
function qaApipXmlEscape(value){
  return String(value??'').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
}
function qaApipCellXmlFromAttrs(attrs,value,kind='string'){
  const cleanAttrs=String(attrs||'').replace(/\s+t="[^"]*"/g,'');
  if(value===null||value===undefined||value==='')return `<c${cleanAttrs}></c>`;
  if(kind==='number')return `<c${cleanAttrs} t="n"><v>${String(Number(value))}</v></c>`;
  return `<c${cleanAttrs} t="inlineStr"><is><t xml:space="preserve">${qaApipXmlEscape(value)}</t></is></c>`;
}
function qaApipPatchCellXml(xml,address,value,kind='string'){
  const safeAddress=String(address).replace(/[^A-Z0-9]/g,'');
  const rx=new RegExp(`<c\\b([^>]*\\br="${safeAddress}"[^>]*)>([\\s\\S]*?)<\\/c>|<c\\b([^>]*\\br="${safeAddress}"[^>]*)\\s*\\/>`);
  let changed=false;
  const next=xml.replace(rx,(whole,normalAttrs,_body,selfAttrs)=>{changed=true;return qaApipCellXmlFromAttrs(normalAttrs??selfAttrs,value,kind);});
  if(!changed)throw new Error(`Sel ${safeAddress} tidak ditemukan di workbook template.`);
  return next;
}
function qaApipPatchCellsXml(xml,updates){
  const found=new Set();
  const rx=/<c\b([^>]*\br="([A-Z]+[0-9]+)"[^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*\br="([A-Z]+[0-9]+)"[^>]*)\s*\/>/g;
  const next=xml.replace(rx,(whole,attrs1,address1,_body,attrs2,address2)=>{
    const address=address1||address2;if(!updates.has(address))return whole;
    found.add(address);return qaApipCellXmlFromAttrs(attrs1??attrs2,updates.get(address).value,updates.get(address).kind||'string');
  });
  const missing=[...updates.keys()].filter(address=>!found.has(address));
  if(missing.length)throw new Error(`Sel input template tidak ditemukan: ${missing.slice(0,8).join(', ')}${missing.length>8?'…':''}.`);
  return next;
}
function qaApipCorrectValidationRanges(sheetXml){
  // Rentang validasi pada berkas sumber bergeser: opsi Ketersediaan, Ya/Tidak, dan Substansi harus mengikuti kolom input berjudulnya.
  const ranges=[['K6:K676','L6:L676'],['M6:N676','N6:O676'],['O6:O676','P6:P676']];
  for(const [from,to] of ranges){
    const needle=`sqref="${from}"`;
    if(!sheetXml.includes(needle))throw new Error(`Validasi Excel untuk rentang ${from} tidak ditemukan.`);
    sheetXml=sheetXml.replace(needle,`sqref="${to}"`);
  }
  return sheetXml;
}
function qaApipAppendExternalLinks(sheetXml,relationshipsXml,entries){
  const rows=(Array.isArray(entries)?entries:[]).filter(x=>x&&/^K[0-9]+$/.test(x.address)&&/^https?:\/\//i.test(String(x.url||'')));
  if(!rows.length)return {sheetXml,relationshipsXml};
  const used=new Set();
  for(const match of relationshipsXml.matchAll(/<Relationship\b[^>]*\bId="([^"]+)"/g))used.add(match[1]);
  const relationshipParts=[];const hyperlinkParts=[];let counter=1;
  rows.forEach(entry=>{
    let id=`rIdQA${counter++}`;while(used.has(id))id=`rIdQA${counter++}`;used.add(id);
    relationshipParts.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${qaApipXmlEscape(entry.url)}" TargetMode="External"/>`);
    hyperlinkParts.push(`<hyperlink ref="${entry.address}" r:id="${id}" tooltip="${qaApipXmlEscape(entry.tooltip||'Buka file evidence terhubung')}"/>`);
  });
  if(!/xmlns:r="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships"/.test(sheetXml.slice(0,sheetXml.indexOf('>')+1))){
    sheetXml=sheetXml.replace('<worksheet','<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"');
  }
  const existing=sheetXml.match(/<hyperlinks(?:\s[^>]*)?>([\s\S]*?)<\/hyperlinks>/);
  if(existing)sheetXml=sheetXml.replace(existing[0],existing[0].replace('</hyperlinks>',`${hyperlinkParts.join('')}</hyperlinks>`));
  else if(sheetXml.includes('</dataValidations>'))sheetXml=sheetXml.replace('</dataValidations>',`</dataValidations><hyperlinks>${hyperlinkParts.join('')}</hyperlinks>`);
  else if(sheetXml.includes('<printOptions'))sheetXml=sheetXml.replace('<printOptions',`<hyperlinks>${hyperlinkParts.join('')}</hyperlinks><printOptions`);
  else throw new Error('Lokasi hyperlink pada sheet template tidak ditemukan.');
  relationshipsXml=relationshipsXml.replace('</Relationships>',`${relationshipParts.join('')}</Relationships>`);
  return {sheetXml,relationshipsXml};
}
// Append a separate evidence-level QA sheet without rewriting any of the four
// official template sheets, their formula cells, validations, or source grading.
async function qaApipAddFullEvidenceSheet(zip){
  const paths=['xl/workbook.xml','xl/_rels/workbook.xml.rels','[Content_Types].xml'];
  const parts=await Promise.all(paths.map(async path=>{
    const file=zip.file(path);if(!file)throw new Error('Komponen workbook hilang: '+path);
    return file.async('string');
  }));
  let [workbook,rels,types]=parts;
  const usedIds=[...rels.matchAll(/\bId="rId(\d+)"/g)].map(match=>Number(match[1]));
  const relId='rId'+(Math.max(0,...usedIds)+1);
  const sheetIds=[...workbook.matchAll(/\bsheetId="(\d+)"/g)].map(match=>Number(match[1]));
  const sheetNumber=Math.max(0,...sheetIds)+1;
  const sourcePath=`xl/worksheets/sheet${sheetNumber}.xml`;
  if(zip.file(sourcePath))throw new Error('Nomor sheet export sudah terpakai.');
  const name='Evidence per File';
  if(workbook.includes(`name="${name}"`))throw new Error('Sheet evidence sudah ada pada template.');
  const byGrade=new Map();
  for(const item of (qaApipMaster.items||[])){
    const key=qaApipEvidenceKey(item.subCode,item.paramId,item.grade);
    if(!byGrade.has(key))byGrade.set(key,[]);
    byGrade.get(key).push(item);
  }
  const assigned=new Map();
  const grouped=new Map();
  for(const file of qaApipVisibleEvidenceForScope()){
    const key=qaApipEvidenceKey(file.subunsur,file.paramId,file.grade);
    if(!grouped.has(key))grouped.set(key,[]);
    grouped.get(key).push(file);
  }
  for(const [key,files] of grouped){
    for(const entry of qaApipReviewAssignments(byGrade.get(key)||[],files.filter(file=>Boolean(file.uploadId)))){
      if(entry.item)assigned.set(String(entry.file.uploadId),entry.item);
    }
  }
  const cols=['No','Target KK','Unsur','Kode Subunsur','Uraian Subunsur','Kode Parameter','Uraian Parameter','Grade','Level','Nama Evidence','ID Upload','Kode Evidence','Status Pemetaan','Butir QA','Ketersediaan','Identitas Dokumen','Keabsahan','Periode Sesuai','Substansi','Catatan','Nilai','Kesimpulan','Kriteria Terbaru','Fokus/Penjelasan','Evidence Disarankan','Alamat Evidence'];
  const colName=i=>{let n=i+1,out='';while(n){out=String.fromCharCode(65+(n-1)%26)+out;n=Math.floor((n-1)/26);}return out;};
  const cell=(v,index,row)=>{
    const coord=colName(index)+row;
    const value=String(v??'').slice(0,32767);
    // Always export names and notes as literal strings: do not execute formulas
    // supplied through filenames or notes (Excel formula injection guard).
    return `<c r="${coord}" t="inlineStr"><is><t xml:space="preserve">${qaApipXmlEscape(value)}</t></is></c>`;
  };
  const header=`<row r="1">${cols.map((v,i)=>cell(v,i,1)).join('')}</row>`;
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const physical=qaApipEvidenceFiles;
  const rows=physical.map((file,i)=>{
    const uploadId=String(file.uploadId||'');
    const slot=assigned.get(uploadId);
    const state=slot?qaApipGetState(slot.id):{};
    const targets=qaApipFileTargetCodes(file);
    const mapped=file.qaLocationValid&&targets.some(target=>allowed.has(target));
    const warning=mapped?'Terhubung':(file.qaMappingWarning||'Target tidak sesuai akun; periksa metadata sumber');
    const source=qaApipSourceMetadata(file)||{};
    const values=[i+1,targets.map(t=>QA_APIP_TARGET_LABEL[t]||t).join(', '),source.unsur||String(file.subunsur||'').split('.')[0],file.subunsur||'',source.subunsur||'',file.paramId||'',source.parameter||'',file.grade||'',QA_APIP_GRADE_ORDER.indexOf(file.grade)+1,
      qaApipFileName(file),uploadId,file.evidenceKey||'',warning,
      slot?(slot.extraFileReview?'Per file':slot.itemNo):'',state.availability||'',state.identityDoc||'',state.validity||'',state.periodOk||'',state.substance||'',state.note||'',state.score===null||state.score===undefined?'':state.score,state.conclusion||'',source.kriteria||'',source.penjelasan||'',(source.evidenceDisarankan||[]).join(' | '),qaApipFileUrl(file)];
    return `<row r="${i+2}">${values.map((v,k)=>cell(v,k,i+2)).join('')}</row>`;
  }).join('');
  const lastRow=physical.length+1;
  const sheet=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:Z${lastRow}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols><col min="1" max="1" width="7" customWidth="1"/><col min="2" max="5" width="17" customWidth="1"/><col min="6" max="6" width="50" customWidth="1"/><col min="7" max="9" width="30" customWidth="1"/><col min="10" max="18" width="23" customWidth="1"/><col min="19" max="22" width="23" customWidth="1"/><col min="23" max="26" width="52" customWidth="1"/></cols><sheetData>${header}${rows}</sheetData><autoFilter ref="A1:Z${lastRow}"/></worksheet>`;
  workbook=workbook.replace('</sheets>',`<sheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" name="${name}" sheetId="${sheetNumber}" state="visible" r:id="${relId}"/></sheets>`);
  rels=rels.replace('</Relationships>',`<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet${sheetNumber}.xml" Id="${relId}"/></Relationships>`);
  types=types.replace('</Types>',`<Override PartName="/${sourcePath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file(paths[0],workbook);zip.file(paths[1],rels);zip.file(paths[2],types);zip.file(sourcePath,sheet);
  return physical.length;
}
async function exportQaApipExcel(){
  if(!qaApipCurrentRow||!qaApipMaster){qaApipSetStatus('Export Excel QA APIP tidak tersedia.','error');return;}
  const btn=document.getElementById('qaApipExport');if(btn){btn.disabled=true;setUiLabel(btn,'clock','Menyiapkan Excel...');}
  try{
    await ensureExportLibrary('JSZip');
    // Muat ulang sumber file sekali agar isi export mengikutkan upload Evidence Struktur & Proses yang paling baru.
    await refreshQaApipEvidenceFiles(true);
    const res=await fetch('/Template_Penjaminan_Kualitas_QA_APIP_KAWAL_SPIP.xlsx?v=20261012.3',{cache:'no-cache'});
    if(!res.ok)throw new Error(`Template Excel tidak ditemukan (HTTP ${res.status}).`);
    const zip=await JSZip.loadAsync(await res.arrayBuffer());
    const sheet1File=zip.file('xl/worksheets/sheet1.xml');
    const sheet2File=zip.file('xl/worksheets/sheet2.xml');
    const relFile=zip.file('xl/worksheets/_rels/sheet2.xml.rels');
    if(!sheet1File||!sheet2File||!relFile)throw new Error('Bagian worksheet template tidak lengkap; export dibatalkan agar file tidak rusak.');
    let sheet1=await sheet1File.async('string');
    let sheet2=await sheet2File.async('string');
    let relationships=await relFile.async('string');
    // Hanya mengganti sel input. Semua formula, format, merge, petunjuk cetak dan sheet rekap berasal dari Excel asli; rentang validasi input diperbaiki agar sesuai judul kolom.
    sheet1=qaApipPatchCellXml(sheet1,'C5',qaApipCurrentRow.opd||'','string');
    sheet1=qaApipPatchCellXml(sheet1,'C6',Number(currentYear)||Number(new Date().getFullYear()),'number');
    const hyperlinks=[];const cellUpdates=new Map();
    // Export has one evidence file per actual QA row, matching the file-specific
    // cards. Unused template rows retain their original position and formulas.
    const exportGroups=new Map(),qaFileByItem=new Map();
    for(const it of (qaApipMaster.items||[])){
      const key=qaApipEvidenceKey(it.subCode,it.paramId,it.grade);
      if(!exportGroups.has(key))exportGroups.set(key,[]);
      exportGroups.get(key).push(it);
    }
    for(const groupItems of exportGroups.values()){
      const sourceFiles=qaApipFilesAtGrade(groupItems,'all').filter(file=>Boolean(file.uploadId));
      for(const {file,item} of qaApipReviewAssignments(groupItems,sourceFiles)){
        if(item)qaFileByItem.set(item.id,file);
      }
    }
    (qaApipMaster.items||[]).forEach(it=>{
      const state=qaApipGetState(it.id);const assigned=qaFileByItem.get(it.id);const files=assigned?[assigned]:[];const row=Number(it.sourceRow);
      const fileText=files.map((f,i)=>`${f.targetCode||'Target'}${QA_APIP_TARGET_LABEL[String(f.targetCode||'')]?' · '+QA_APIP_TARGET_LABEL[String(f.targetCode)]:''} — ${qaApipFileName(f,i)}`).join('\n').slice(0,30000);
      [['K',fileText],['L',state.availability||''],['M',state.identityDoc||''],['N',state.validity||''],['O',state.periodOk||''],['P',state.substance||''],['Q',state.note||'']].forEach(([col,value])=>cellUpdates.set(`${col}${row}`,{value,kind:'string'}));
      const firstLink=files.find(file=>/^https?:\/\//i.test(String(qaApipFileUrl(file)||'')));
      if(firstLink)hyperlinks.push({address:`K${row}`,url:qaApipFileUrl(firstLink),tooltip:`Buka evidence ${firstLink.targetCode||'target belum tercatat'}: ${qaApipFileName(firstLink)}`});
    });
    sheet2=qaApipPatchCellsXml(sheet2,cellUpdates);
    sheet2=qaApipCorrectValidationRanges(sheet2);
    const linked=qaApipAppendExternalLinks(sheet2,relationships,hyperlinks);
    sheet2=linked.sheetXml;relationships=linked.relationshipsXml;
    zip.file('xl/worksheets/sheet1.xml',sheet1);
    zip.file('xl/worksheets/sheet2.xml',sheet2);
    zip.file('xl/worksheets/_rels/sheet2.xml.rels',relationships);
    const fullFileCount=await qaApipAddFullEvidenceSheet(zip);
    // Workbook dihitung ulang saat dibuka di Excel; formula sel R/S/U dan semua sheet rekap tetap persis dari template sumber.
    const blob=await zip.generateAsync({type:'blob',compression:'DEFLATE',compressionOptions:{level:6}});
    const safe=(qaApipCurrentRow.opd||'OPD').replace(/[\\/:*?"<>|]/g,' ').trim().substring(0,65)||'OPD';
    const filename=`${safe}-${currentYear}-Penjaminan-Kualitas-QA-APIP.xlsx`;
    const objectUrl=URL.createObjectURL(blob);const anchor=document.createElement('a');anchor.href=objectUrl;anchor.download=filename;anchor.style.display='none';document.body.appendChild(anchor);anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(objectUrl),1500);
    qaApipSetStatus(`Ekspor Excel QA berhasil: ${fullFileCount} file tercatat satu per baris pada sheet Evidence per File. Empat sheet dan rumus template QA lama tetap dipertahankan.`,'success');
  }catch(err){qaApipSetStatus('Export QA APIP gagal: '+(err.message||err),'error');}
  finally{if(btn){btn.disabled=false;setUiLabel(btn,'download','Export Excel');}}
}
let qaMappingPage=0;
let qaMappingSearch='';
function renderQaMappingInventory(){
  const allowed=new Set(assessmentAllowedTargets(qaApipCurrentRow||''));
  const source=workbookEvidenceMaster?.liveSourceStatus;
  const counts=(workbookEvidenceMaster?.targets||[]).map(t=>`${QA_APIP_TARGET_LABEL[t.code]||t.code}: ${(t.parameters||[]).length} parameter`).join(' · ');
  const q=qaMappingSearch.trim().toLocaleLowerCase('id');
  const files=qaApipEvidenceFiles.filter(f=>!q||[f.fileName,f.paramId,f.subunsur,f.grade,...qaApipFileTargetCodes(f)].join(' ').toLocaleLowerCase('id').includes(q));
  const pages=Math.max(1,Math.ceil(files.length/40));qaMappingPage=Math.min(qaMappingPage,pages-1);
  const start=qaMappingPage*40;
  const sourceLabel=source?.live?`Master PM terbaru · ${new Date(source.updatedAt).toLocaleString('id-ID')}`:`Snapshot bawaan · ${source?.message||'Pembaruan master sedang diperiksa.'}`;
  return `<div class="qa-sheet-head"><div><h4>Pemetaan Evidence KK3.1–KK3.4</h4><p>${escapeHtml(counts)}</p><p>${escapeHtml(sourceLabel)}</p></div></div>
    <div class="qa-workbook-note"><b>${qaApipEvidenceFiles.length} file unik ditarik dari ${qaApipSourceFilesCount} record sumber.</b> Setiap file tercatat di bawah. File yang target atau lokasinya belum cocok tetap dapat ditelusuri; nilainya baru dihitung pada target yang sesuai.</div>
    <label>Cari nama file, parameter, Grade, atau T1–T4 <input id="qaMappingSearch" value="${escapeHtml(qaMappingSearch)}" placeholder="Cari evidence…" /></label>
    <div class="qa-summary-table-wrap"><table><thead><tr><th>No.</th><th>File</th><th>Parameter</th><th>Grade</th><th>Target sumber</th><th>Status pemetaan</th></tr></thead><tbody>${files.slice(start,start+40).map((f,i)=>{
      const targets=qaApipFileTargetCodes(f);const inScope=targets.some(t=>allowed.has(t));
      const status=!f.qaLocationValid||!targets.length?'Metadata perlu diperiksa':inScope?'Terhubung ke form QA':'Di luar target OPD ini';
      return `<tr><td>${start+i+1}</td><td>${escapeHtml(f.fileName||'Evidence')}</td><td>${escapeHtml(f.paramId||'—')}</td><td>${escapeHtml(f.grade||'—')}</td><td>${escapeHtml(targets.map(t=>QA_APIP_TARGET_LABEL[t]||t).join(' / ')||'Belum dikenali')}</td><td>${status}</td></tr>`;
    }).join('')||'<tr><td colspan="6">Tidak ada file yang cocok.</td></tr>'}</tbody></table></div>
    <div class="qa-apip-pagination"><span>${files.length?start+1:0}–${Math.min(start+40,files.length)} dari ${files.length} file · halaman ${qaMappingPage+1}/${pages}</span><div><button data-qa-mapping-page="prev" ${qaMappingPage===0?'disabled':''}>Sebelumnya</button><button data-qa-mapping-page="next" ${qaMappingPage>=pages-1?'disabled':''}>Berikutnya</button></div></div>`;
}
document.getElementById('qaApipContent')?.addEventListener('click',event=>{
  const button=event.target.closest('[data-qa-mapping-page]');if(!button)return;
  qaMappingPage=Math.max(0,qaMappingPage+(button.dataset.qaMappingPage==='next'?1:-1));renderQaApipModal();
});
let qaMappingSearchTimer;
document.getElementById('qaApipContent')?.addEventListener('input',event=>{
  if(event.target.id!=='qaMappingSearch')return;
  qaMappingSearch=event.target.value;qaMappingPage=0;clearTimeout(qaMappingSearchTimer);
  qaMappingSearchTimer=setTimeout(()=>{if(qaApipTab!=='mapping')return;const caret=document.getElementById('qaMappingSearch')?.selectionStart;renderQaApipModal();const input=document.getElementById('qaMappingSearch');input?.focus();if(caret!=null)input?.setSelectionRange(caret,caret);},200);
});
document.getElementById('qaApipRefreshMapping')?.addEventListener('click',async function(){
  if(!qaApipCurrentRow||this.disabled)return;
  const row=qaApipCurrentRow,year=String(currentYear);this.disabled=true;
  qaApipSetStatus('Memperbarui master PM KK3.1–KK3.4 dan mencocokkan semua evidence…');
  try{
    // Refresh source only; never overwrite pending form edits or saved reviews.
    if(workbookLiveRefreshPromise)await workbookLiveRefreshPromise;
    await refreshMasterFromGoogleSheet(workbookEvidenceMaster,'PM',true);
    if(qaApipCurrentRow!==row||String(currentYear)!==year)return;
    const source=workbookEvidenceMaster?.liveSourceStatus;
    qaApipIndexEvidence(qaApipEvidenceFiles);qaMappingPage=0;
    if(source?.live){workbookLiveRefreshAt=Date.now();qaApipSetStatus(`Master terbaru diterapkan. ${qaApipEvidenceFiles.length} file unik dicocokkan; lihat tab Pemetaan Evidence.`,'success');}
    else qaApipSetStatus(`Master live belum tersedia. Pemetaan terakhir dipertahankan: ${source?.message||'Coba kembali.'}`,'error');
    if(!isEditingFormField()&&!qaApipSaveTimers.size)renderQaApipModal();
  }catch(error){qaApipSetStatus(error.message,'error');}finally{this.disabled=false;}
});
function renderQaApipModal(){
  const row=qaApipCurrentRow;if(!row)return;document.querySelectorAll('#qaApipTabs [data-qa-tab]').forEach(b=>b.classList.toggle('active',b.dataset.qaTab===qaApipTab));qaApipUpdateModalSummary(row);const c=document.getElementById('qaApipContent');if(!c)return;
  if(qaApipTab==='mapping')c.innerHTML=renderQaMappingInventory();else if(qaApipTab==='petunjuk')c.innerHTML=renderQaApipPetunjuk();else if(qaApipTab==='rekapParameter')c.innerHTML=renderQaApipRekapParameter();else if(qaApipTab==='rekapUnsur')c.innerHTML=renderQaApipRekapUnsur();else c.innerHTML=renderQaApipChecklist();
}
function qaApipSyncActiveItem(msg){
  if(!qaApipCurrentRow||String(qaApipCurrentRow.id)!==String(msg.opdId)||!qaApipMaster)return;
  const item=qaApipMasterIndex.get(qaApipLocationKey(msg.subunsur,msg.paramId,msg.grade,msg.itemNo));if(!item)return;
  // A local edit with a pending autosave takes precedence to avoid erasing typing.
  if(qaApipSaveTimers.has(item.id))return;
  if(msg.deleted)qaApipStateMap.delete(item.id);
  else if(msg.item)qaApipSetState(item.id,qaApipNormalizeState({...msg.item,fileUploadId:msg.item.fileUploadId||qaApipGetState(item.id).fileUploadId}));
  const st=qaApipGetState(item.id);const rowEl=document.querySelector(`#qaApipContent [data-qa-item="${CSS.escape(item.id)}"]`);
  if(rowEl){['availability','identityDoc','validity','periodOk','substance','note'].forEach(field=>{const control=rowEl.querySelector(`[data-qa-field="${field}"]`);if(control)control.value=st[field]||'';});qaApipUpdateItemRow(rowEl);}
  else qaApipUpdateModalSummary(qaApipCurrentRow);
  if(qaApipTab!=='form')renderQaApipModal();
}
async function openQaApipModal(id){
  const row=rows.find(r=>String(r.id)===String(id));if(!row)return;qaApipCurrentRow=row;qaApipEditingRowId=row.id;qaApipTab='form';qaApipDiagnosticPage=0;qaMappingPage=0;qaMappingSearch='';qaApipFilters={search:'',subCode:'all',grade:'all',target:'all',page:0};
  const modal=document.getElementById('qaApipModal');if(!modal)return;document.getElementById('qaApipModalOpdName').textContent=`${row.opd||'Tanpa Nama'} · Tahun ${currentYear}`;modal.classList.add('active');qaApipSetStatus('Memuat template QA APIP dan tarikan evidence...');
  const openedYear=String(currentYear);
  const stillCurrent=()=>qaApipCurrentRow&&String(qaApipCurrentRow.id)===String(row.id)&&String(currentYear)===openedYear;
  try{
    await Promise.all([ensureQaApipMasterLoaded(),ensureWorkbookEvidenceMasterLoaded()]);
    if(!stillCurrent())return;
    const loaded=await loadQaApipData(row);
    if(!loaded||!stillCurrent())return;
    qaApipSetStatus(`${qaApipEvidenceFiles.length} file unik ditarik. Pemetaan KK3.1–KK3.4 tersedia pada tab Pemetaan Evidence.${workbookEvidenceMaster?.liveSourceStatus?.live?'Master PM live terhubung.':' Snapshot tersedia; pembaruan master live diperiksa terpisah.'}`,'success');renderQaApipModal();
  }
  catch(err){if(stillCurrent())qaApipSetStatus('Gagal memuat QA APIP: '+(err.message||err),'error');}
}
function closeQaApipModal(){
  // Flush the currently rendered dirty rows before releasing the OPD context.
  qaApipSaveTimers.forEach((timer,id)=>{clearTimeout(timer);const rowEl=qaApipPendingRows.get(String(id))||document.querySelector(`#qaApipContent [data-qa-item="${CSS.escape(String(id))}"]`);if(rowEl)saveQaApipChecklistFromDom(rowEl);});
  clearTimeout(qaApipRefreshTimer);qaApipRefreshTimer=null;
  clearTimeout(qaApipSearchTimer);qaApipSearchTimer=null;
  qaApipSaveTimers.clear();qaApipPendingRows.clear();document.getElementById('qaApipModal')?.classList.remove('active');qaApipEditingRowId=null;qaApipCurrentRow=null;qaApipStateMap=new Map();qaApipEvidenceFiles=[];qaApipEvidenceIndex=new Map();qaApipEvidenceUnmapped=[];qaApipSourceFilesCount=0;qaApipExtraItems=new Map();qaApipEvidenceLocationMap=null;
}
document.addEventListener('click',e=>{
  const tab=e.target.closest('#qaApipTabs [data-qa-tab]');if(tab){qaApipTab=tab.dataset.qaTab;renderQaApipModal();return;}
  const exp=e.target.closest('#qaApipExport');if(exp){exportQaApipExcel();return;}
  const diagBtn=e.target.closest('[data-qa-diagnostic]');
  if(diagBtn&&!diagBtn.disabled){qaApipDiagnosticPage=Math.max(0,qaApipDiagnosticPage+(diagBtn.dataset.qaDiagnostic==='next'?1:-1));renderQaApipModal();const diag=document.querySelector('#qaApipContent .qa-mapping-diagnostic');if(diag)diag.open=true;return;}
  const pageBtn=e.target.closest('.qa-apip-page-btn');if(pageBtn&&!pageBtn.disabled){qaApipFilters.page=Math.max(0,qaApipFilters.page+(pageBtn.dataset.qaPage==='next'?1:-1));renderQaApipModal();return;}
  const qbtn=e.target.closest('.btn-qa-apip');if(qbtn){openQaApipModal(qbtn.dataset.id);return;}
});
document.addEventListener('input',e=>{
  const target=e.target;
  if(target?.id==='qaApipSearch'){
    const value=target.value;const pos=target.selectionStart;qaApipFilters.search=value;qaApipFilters.page=0;
    clearTimeout(qaApipSearchTimer);
    qaApipSearchTimer=setTimeout(()=>{if(!qaApipCurrentRow)return;renderQaApipModal();const next=document.getElementById('qaApipSearch');if(next){next.focus();try{next.setSelectionRange(pos,pos);}catch{}}},200);
    return;
  }
  const f=target?.closest?.('#qaApipContent [data-qa-field]');if(f){const rowEl=f.closest('.qa-item-row');if(rowEl){qaApipUpdateItemRow(rowEl);scheduleQaApipSave(rowEl);}}
});
document.addEventListener('change',e=>{
  const target=e.target;
  if(target?.id==='qaApipSubFilter'||target?.id==='qaApipGradeFilter'||target?.id==='qaApipTargetFilter'){
    if(target.id==='qaApipSubFilter')qaApipFilters.subCode=target.value;else if(target.id==='qaApipGradeFilter')qaApipFilters.grade=target.value;else qaApipFilters.target=target.value;qaApipFilters.page=0;renderQaApipModal();return;
  }
  const f=target?.closest?.('#qaApipContent [data-qa-field]');if(f){const rowEl=f.closest('.qa-item-row');if(rowEl){qaApipUpdateItemRow(rowEl);scheduleQaApipSave(rowEl);}}
});
document.addEventListener('blur',e=>{const f=e.target?.closest?.('#qaApipContent [data-qa-field]');if(f)scheduleQaApipSave(f.closest('.qa-item-row'));},true);
document.getElementById('qaApipClose')?.addEventListener('click',closeQaApipModal);document.getElementById('qaApipCloseFooter')?.addEventListener('click',closeQaApipModal);
// ===== KERTAS KERJA PM SPIP — WORKBOOK SHAPE KK3.1–KK3.4 =====
// PM tidak menggunakan bentuk checklist QA APIP. Master dan alur mengikuti
// sheet KK3.1, KK3.2, KK3.3, KK3.4 pada workbook: satu parameter = satu
// blok 5 Grade (A–E), dengan input Hasil Pengujian + Grade Hasil + AoI/Penyebab.
// Evidence hanya ditarik read-only dari Evidence Struktur & Proses.
let kkPmMaster=null;
let kkRpjmdMaster=null;
let kkRpjmdMappings=new Map();
let kkFullWorkbookManifest=null;
let kkPmWorkbookData=null;
let kkPmWorkbookSheets=[];
let kkPmWorkbookNeedsSync=false;
let kkPmWorkbookSyncReason='';
let kkPmWorkbookOpenBusy=false;
let kkPmSelectedSheet='';
const KK_PM_TOTAL_PARAMETERS=183;
let kkPmCurrentRow=null;
let kkPmEditingRowId=null;
let kkPmTab='allSheets';
let kkPmStateMap=new Map();
let kkPmMetaMap=new Map();
let kkPmSaveTimers=new Map();
let kkPmMetaSaveTimers=new Map();
let kkPmFilters={search:'',unsur:'all',subunsur:'all'};
const KK_PM_TARGETS=['T1','T2','T3','T4'];
const KK_PM_GRADE_LEVEL={A:5,B:4,C:3,D:2,E:1};
const KK_PM_GRADE_STAGE={A:'A – Perbaikan Berkelanjutan',B:'B – Evaluasi & Tindak Lanjut',C:'C – Implementasi',D:'D – Komunikasi & Pemahaman',E:'E – Kebijakan/Formalitas'};

function kkPmSetStatus(msg,type=''){
  const el=document.getElementById('kkPmStatus'); if(!el)return;
  el.textContent=msg||''; el.className='kk-pm-status'+(type?' '+type:''); el.style.display=msg?'block':'none';
}
function kkPmStateKey(target,sub,paramId){return `${target}|${sub}|${paramId}`;}
function kkPmGetState(target,sub,paramId){return kkPmStateMap.get(kkPmStateKey(target,sub,paramId))||{};}
function kkPmSetState(target,sub,paramId,value){kkPmStateMap.set(kkPmStateKey(target,sub,paramId),{...value});}
function kkPmMetaKey(target){return String(target||'');}
function kkPmGetMeta(target){return kkPmMetaMap.get(kkPmMetaKey(target))||{};}
function kkPmGradeText(g){return g?`${g} · Level ${KK_PM_GRADE_LEVEL[g]}`:'—';}
function kkPmTarget(target){return (kkPmMaster?.targets||[]).find(t=>t.code===target);}
function kkPmParamCount(target){return Number(kkPmTarget(target)?.parameterCount||0);}
function kkPmParamList(target){return kkPmTarget(target)?.parameters||[];}
let kkPmEvidenceFiles=[];
function kkPmLinkedFilesForParam(row,p){
  const out=[]; const seen=new Set();
  const key=p?.evidenceKey || `${p?.target||''}|${p?.subCode||''}|${p?.paramId||''}`;
  const files=(kkPmEvidenceFiles||[]).filter(f=>String(f.evidenceKey||'')===String(key));
  files.forEach((file,i)=>{const url=file?.url||file?.gdriveUrl||'';const id=file?.uploadId||file?.gdriveId||url||`${p.paramId}-${file.grade||''}-${i}`;if(seen.has(id))return;seen.add(id);out.push({file,grade:String(file.grade||''),level:Number(file.level||0),url,name:file.fileName||'Evidence'});});
  return out;
}
function kkPmEvidenceHtml(row,p,selectedGrade=''){
  const files=kkPmLinkedFilesForParam(row,p);
  if(!files.length)return `<div class="kk-pm-evidence-empty">Belum ada file yang terhubung dari <b>Evidence Struktur &amp; Proses</b> untuk parameter ini.</div>`;
  return `<div class="kk-pm-evidence-list">${files.map(f=>{const name=escapeHtml(f.name);const href=f.url?escapeHtml(f.url):'';const active=selectedGrade===f.grade?' active':'';return `<div class="kk-pm-evidence-item${active}"><span class="kk-pm-evidence-grade">${escapeHtml(f.grade)}</span><span>${f.file?.uploadId?`<button type="button" class="file-name-preview" data-opd-id="${escapeHtml(String(row.id))}" data-upload-id="${escapeHtml(String(f.file.uploadId))}" data-file-name="${name}" data-file-type="${escapeHtml(String(f.file.fileType||'application/octet-stream'))}">${name}</button>`:name}</span></div>`;}).join('')}</div>`;
}
function kkPmMasterKey(target,p){return `${target}|${p.subCode}|${p.paramId}`;}
let kkPmMasterRefreshPromise=null;
async function ensureKkPmMasterLoaded(forceRefresh=true){
  // Muat snapshot statis tanpa cache browser ketika master belum ada; refresh live harus terjadi
  // setiap modal PM dibuka agar perubahan master tidak tertahan pada objek kkPmMaster lama.
  if(!kkPmMaster){
    const r=await fetch('/kk-pm-exact-workbook-master.json?v=20261015.2',{cache:'no-store'});
    if(!r.ok)throw new Error(`Master KK PM SPIP tidak dapat dimuat (HTTP ${r.status})`);
    kkPmMaster=await r.json();
  }
  if(forceRefresh){
    // Satu refresh bersama untuk beberapa modal/call yang berimpit, bukan request live duplikat.
    if(!kkPmMasterRefreshPromise){
      const masterAtStart=kkPmMaster;
      kkPmMasterRefreshPromise=refreshMasterFromGoogleSheet(masterAtStart,'PM').finally(()=>{kkPmMasterRefreshPromise=null;});
    }
    await kkPmMasterRefreshPromise;
  }
  return kkPmMaster;
}
async function ensureKkRpjmdMasterLoaded(){
  if(kkRpjmdMaster)return kkRpjmdMaster;
  const r=await fetch('/rpjmd-mahakam-ulu-2025-2029-master.json',{cache:'no-cache'});
  if(!r.ok)throw new Error('Master sasaran RPJMD Mahakam Ulu tidak dapat dimuat.');
  kkRpjmdMaster=await r.json(); return kkRpjmdMaster;
}
async function loadKkRpjmdMappings(row){
  const d=await callServerWithRetry('getKkRpjmdMappings',{opdId:row.id,year:currentYear},2);
  kkRpjmdMappings=new Map((Array.isArray(d?.mappings)?d.mappings:[]).map(x=>[String(x.workpaperCode||''),x]));
  return d;
}
const KK_RPJMD_WORKPAPERS=[
 {code:'KKE 1.1 SASTRA',title:'KKE 1.1 · Sasaran Strategis Pemda',hint:'Koordinasi utama: BP4D/Bappelitbangda'},
 {code:'KKE 1.2 SASTRA OPD',title:'KKE 1.2 · Sasaran Strategis OPD',hint:'OPD mengaitkan Renstra/Renja dengan sasaran daerah'},
 {code:'KKE 2.1 SASPRO',title:'KKE 2.1 · Sasaran Program',hint:'Keterkaitan program dengan hasil/sasaran RPJMD'},
 {code:'KKE 2.2 SASKEG',title:'KKE 2.2 · Sasaran Kegiatan',hint:'Keterkaitan kegiatan dengan program dan sasaran'},
 {code:'KKE 2.3 SASSUBKEG',title:'KKE 2.3 · Sasaran Subkegiatan',hint:'Keterkaitan subkegiatan dengan output dan sasaran'},
 {code:'KK 5.1 A',title:'KK 5.1 A · Capaian RPJMD',hint:'Gunakan indikator resmi dan sumber data pemilik indikator'},
 {code:'KK 5.1 B',title:'KK 5.1 B · Capaian OPD',hint:'Gunakan indikator/target Renstra dan sumber data OPD'},
 {code:'KK 5.1 C',title:'KK 5.1 C · Capaian terkait',hint:'Pilih hanya sasaran yang benar-benar didukung isi kertas kerja'}
];
function kkRpjmdGoals(){return (kkRpjmdMaster?.objectives||[]).flatMap(o=>(o.goals||[]).map(g=>({...g,objectiveCode:o.code,objectiveName:o.name})));}
function kkRpjmdRenderMapping(){
 const goals=kkRpjmdGoals(); const canVerify=['admin','auditor','ppupd','irban'].includes(String(currentUser?.role||''));
 const options=goals.map(g=>`<option value="${escapeHtml(g.code)}">${escapeHtml(g.code+' · '+g.name)}</option>`).join('');
 const referenceHtml=`<details class="kk-pm-rpjmd-reference"><summary>Lihat daftar indikator dan target tahunan RPJMD</summary>${(kkRpjmdMaster?.objectives||[]).map(o=>`<section><h5>${escapeHtml(o.code+' · '+o.name)}</h5>${(o.objectiveIndicators||[]).map(i=>`<div class="kk-pm-rpjmd-indicator"><b>Indikator tujuan: ${escapeHtml(i.name)}</b><span>${Object.entries(i.targets||{}).map(([y,v])=>escapeHtml(y+': '+v)).join(' · ')}</span></div>`).join('')}${(o.goals||[]).map(g=>`<div class="kk-pm-rpjmd-indicator"><b>${escapeHtml(g.code+' · '+g.name)}</b>${(g.indicators||[]).map(i=>`<span>${escapeHtml(i.name)} — ${Object.entries(i.targets||{}).map(([y,v])=>escapeHtml(y+': '+v)).join(' · ')}</span>`).join('')}</div>`).join('')}</section>`).join('')}</details>`;
 return `<div class="kk-pm-rpjmd-intro"><div class="kk-pm-kicker">MASTER DOKUMEN PERENCANAAN</div><h4>${escapeHtml(kkRpjmdMaster?.vision||'RPJMD 2025–2029')}</h4><p>Sumber: Perda Kabupaten Mahakam Ulu Nomor 1 Tahun 2026, Bab III §3.1.2, Tabel 3.6 (halaman tercetak 195–198). Pemetaan ini menghubungkan kertas kerja penetapan tujuan dengan sasaran daerah. Pemetaan <b>tidak otomatis menentukan grade, skor SPIP, MRI, IEPK, atau nilai resmi</b>; penilaian tetap mengikuti parameter dan formula workbook BPKP.</p><div class="kk-pm-rpjmd-stats"><span><b>${(kkRpjmdMaster?.objectives||[]).length}</b> tujuan RPJMD</span><span><b>${goals.length}</b> sasaran strategis</span><span><b>2025–2029</b> periode RPJMD</span></div></div>${referenceHtml}
 ${KK_RPJMD_WORKPAPERS.map(w=>{const m=kkRpjmdMappings.get(w.code)||{};const selected=new Set(Array.isArray(m.goalCodes)?m.goalCodes:[]);return `<section class="kk-pm-rpjmd-card" data-rpjmd-card="${escapeHtml(w.code)}"><div class="kk-pm-rpjmd-card-head"><div><h5>${escapeHtml(w.title)}</h5><p>${escapeHtml(w.hint)}</p></div><span class="kk-pm-rpjmd-status ${m.status==='Terverifikasi'?'is-verified':m.status==='Perlu Perbaikan'?'is-returned':'is-pending'}">${escapeHtml(m.status||'Belum Diajukan')}</span></div><label for="rpjmd-goals-${escapeHtml(w.code.replace(/[^A-Za-z0-9]/g,''))}">Sasaran/tujuan RPJMD terkait (pilih satu atau lebih)</label><select multiple size="5" id="rpjmd-goals-${escapeHtml(w.code.replace(/[^A-Za-z0-9]/g,''))}" data-rpjmd-goals="${escapeHtml(w.code)}">${options.replace(/<option value="([^"]+)">/g,(all,code)=>`<option value="${code}"${selected.has(code)?' selected':''}>`)}</select><small>Pilih dengan Ctrl (Windows) untuk beberapa sasaran. Jangan pilih sasaran hanya karena nama mirip; pastikan ada hubungan logis dengan sasaran, program, kegiatan atau indikator.</small><label for="rpjmd-rationale-${escapeHtml(w.code.replace(/[^A-Za-z0-9]/g,''))}">Uraian hubungan/keterkaitan</label><textarea id="rpjmd-rationale-${escapeHtml(w.code.replace(/[^A-Za-z0-9]/g,''))}" data-rpjmd-rationale="${escapeHtml(w.code)}" rows="3" maxlength="3000" placeholder="Jelaskan hubungan sasaran dengan Renstra/Renja, program/kegiatan, indikator, risiko, dan bukti pendukung.">${escapeHtml(m.rationale||'')}</textarea><div class="kk-pm-rpjmd-card-foot"><small>${m.updatedAt?'Diperbarui '+escapeHtml(new Date(m.updatedAt).toLocaleString('id-ID')):'Belum ada data tersimpan'}${m.verifierName?' · Verifikator: '+escapeHtml(m.verifierName):''}</small><button type="button" class="kk-pm-action" data-rpjmd-save="${escapeHtml(w.code)}">Simpan & Ajukan Verifikasi</button></div>${m.verifierNote?`<div class="kk-pm-rpjmd-note"><b>Catatan verifikasi:</b> ${escapeHtml(m.verifierNote)}</div>`:''}${canVerify&&m.status==='Menunggu Verifikasi'?`<div class="kk-pm-rpjmd-verify"><input data-rpjmd-verifier="${escapeHtml(w.code)}" value="${escapeHtml(currentUser?.displayName||currentUser?.username||'')}" placeholder="Nama verifikator"/><input data-rpjmd-verifier-note="${escapeHtml(w.code)}" placeholder="Catatan (wajib bila perlu perbaikan)" value=""/><button type="button" data-rpjmd-verify="${escapeHtml(w.code)}" data-rpjmd-decision="Terverifikasi"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-check"/></svg> Verifikasi</button><button type="button" data-rpjmd-verify="${escapeHtml(w.code)}" data-rpjmd-decision="Perlu Perbaikan"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-back"/></svg> Kembalikan</button></div>`:''}</section>`;}).join('')}
 <div class="kk-pm-rpjmd-note"><b>Alur peran:</b> OPD mengisi dan mengajukan; BP4D/Bappelitbangda mengoordinasikan konsistensi sasaran dan perencanaan; BPKAD menjadi pemilik data/validasi untuk ranah keuangan dan aset sesuai kewenangan; Inspektorat melakukan penelaahan/penjaminan kualitas. Akses verifikasi pada aplikasi saat ini dibatasi ke Admin dan Irban. Setiap pengajuan/keputusan dicatat pada audit trail.</div>`;
}
async function kkRpjmdSaveMapping(workpaperCode){
 if(!kkPmCurrentRow)return; const select=document.querySelector(`[data-rpjmd-goals="${CSS.escape(workpaperCode)}"]`),rationale=document.querySelector(`[data-rpjmd-rationale="${CSS.escape(workpaperCode)}"]`);
 const goalCodes=Array.from(select?.selectedOptions||[]).map(o=>o.value); const text=String(rationale?.value||'').trim();
 if(!goalCodes.length){kkPmSetStatus('Pilih minimal satu sasaran RPJMD yang terkait.','error');return;}if(text.length<10){kkPmSetStatus('Uraian hubungan/keterkaitan wajib diisi minimal 10 karakter.','error');return;}
 const btn=document.querySelector(`[data-rpjmd-save="${CSS.escape(workpaperCode)}"]`);if(btn){btn.disabled=true;btn.textContent='Menyimpan…';}
 try{await callServerWithRetry('saveKkRpjmdMapping',{opdId:kkPmCurrentRow.id,year:currentYear,workpaperCode,goalCodes,rationale:text},2);await loadKkRpjmdMappings(kkPmCurrentRow);kkPmSetStatus('Pemetaan RPJMD tersimpan dan diajukan untuk verifikasi.','success');kkPmRenderModal();}catch(err){kkPmSetStatus('Gagal menyimpan pemetaan: '+(err.message||err),'error');}finally{if(btn){btn.disabled=false;btn.textContent='Simpan & Ajukan Verifikasi';}}
}
async function kkRpjmdVerifyMapping(workpaperCode,decision){
 if(!kkPmCurrentRow||!['admin','irban'].includes(String(currentUser?.role||''))){kkPmSetStatus('Hanya Admin/Irban yang dapat memverifikasi pemetaan.','error');return;}
 const verifier=document.querySelector(`[data-rpjmd-verifier="${CSS.escape(workpaperCode)}"]`)?.value||'';const note=document.querySelector(`[data-rpjmd-verifier-note="${CSS.escape(workpaperCode)}"]`)?.value||'';
 try{await callServerWithRetry('verifyKkRpjmdMapping',{opdId:kkPmCurrentRow.id,year:currentYear,workpaperCode,decision,verifierName:verifier,note},2);await loadKkRpjmdMappings(kkPmCurrentRow);kkPmSetStatus('Keputusan verifikasi tersimpan.','success');kkPmRenderModal();}catch(err){kkPmSetStatus('Verifikasi gagal: '+(err.message||err),'error');}
}
async function ensureKkFullWorkbookManifestLoaded(sheetMeta=kkPmWorkbookSheets){
  const live=Array.isArray(sheetMeta)?sheetMeta.filter(x=>String(x?.title||x?.sheetName||'').trim()):[];
  const sheetCount=live.length;
  const fullWorkbook=sheetCount>=28;
  const file=fullWorkbook?'/kk-full-workbook-manifest.json?v=20261027-master28-dynamic':'/kk-pm-full-workbook-manifest.json?v=20261027-master28-dynamic';
  const expectedKey=fullWorkbook?'full-dynamic':'pm-dynamic';
  let manifestBase=kkFullWorkbookManifest?.__baseProfile===expectedKey?kkFullWorkbookManifest.__baseManifest:null;
  if(!manifestBase){
    const r=await fetch(file,{cache:'no-store'});
    if(!r.ok)throw new Error('Manifest seluruh workbook KK tidak dapat dimuat');
    manifestBase=await r.json();
    if(!Array.isArray(manifestBase.sheets)||!manifestBase.sheets.length)throw new Error('Manifest workbook tidak memuat daftar sheet.');
  }
  const baseSheets=Array.isArray(manifestBase.sheets)?manifestBase.sheets:[];
  // The live Sheets API metadata is authoritative for sheet name, order, grid size and sheet ID.
  // Reconcile by exact normalized title first, then by position for the canonical 28-sheet workbook.
  const normalizeTitle=value=>String(value||'').trim().replace(/\s+/g,' ').toLocaleUpperCase('en-US');
  const byTitle=new Map(baseSheets.map(x=>[normalizeTitle(x.sheetName||x.title),x]));
  const sourceRows=live.length?live:baseSheets.map((x,i)=>({title:x.sheetName||x.title,index:i,rowCount:0,columnCount:0,sheetId:null}));
  const merged=sourceRows.map((x,i)=>{
    const title=String(x.title||x.sheetName||`Sheet ${i+1}`);
    const base=byTitle.get(normalizeTitle(title))||(sourceRows.length===baseSheets.length?baseSheets[i]:null)||{};
    const rowCount=Number(x.rowCount||0),columnCount=Number(x.columnCount||0);
    const columnName=n=>{let out='';for(let v=Math.max(0,n);v>0;v=Math.floor((v-1)/26))out=String.fromCharCode(65+(v-1)%26)+out;return out||'A';};
    return {...base,sheetName:title,order:Number.isFinite(Number(x.index))?Number(x.index)+1:i+1,sheetId:x.sheetId||x.properties?.sheetId||base.sheetId||null,
      dimension:rowCount&&columnCount?`A1:${columnName(columnCount)}${rowCount}`:(base.dimension||''),
      type:base.type||(i>=baseSheets.length?'support':'support'),phase:base.phase||(i>=baseSheets.length?'Sheet Tambahan Master':'Pendukung'),description:base.description||(i>=baseSheets.length?'Sheet tambahan dari Google Sheets master':'Sheet dari master KK PM SPIP'),
      formulaCount:Number(base.formulaCount||0),sampleRows:Array.isArray(base.sampleRows)?base.sampleRows:[]};
  });
  const countForManifest=merged.length||Number(manifestBase.allSheetCount||baseSheets.length);
  const workpaperCount=merged.filter(x=>x.type==='workpaper').length;
  kkFullWorkbookManifest={...manifestBase,allSheetCount:countForManifest,workpaperSheetCount:workpaperCount||Number(manifestBase.workpaperSheetCount||0),sheets:merged,__profile:expectedKey,__baseProfile:expectedKey,__baseManifest:manifestBase};
  return kkFullWorkbookManifest;
}
async function loadKkPmWorkbookData(row){
  const d=await callServerWithRetry('getKkPmSheets',{opdId:row.id,year:currentYear},2);
  kkPmWorkbookData=d?.kkPmData||{};
  kkPmWorkbookSheets=Array.isArray(d?.sheets)?d.sheets:[];
  kkPmWorkbookNeedsSync=Boolean(d?.needsSync);
  kkPmWorkbookSyncReason=String(d?.needsSyncReason||'');
  // Replace the stale in-memory row pointer with the authoritative D1 link. Other
  // account sessions will similarly re-read D1 before opening a workbook.
  row.kkPmData={...(row.kkPmData||{}),workbook:kkPmWorkbookData};
  if(d?.needsSync)kkPmSetStatus(' '+(d.needsSyncReason||'Workbook perlu disinkronkan dengan master PM terbaru.')+' Klik Buka Spreadsheet PM untuk memperbarui tautan otomatis; jika master tidak tersedia, aplikasi akan menampilkan penyebabnya dan tidak membuka file lama.','error');
  await ensureKkFullWorkbookManifestLoaded(kkPmWorkbookSheets);
  return d;
}
async function loadKkPmData(row){
  const [d,ev]=await Promise.all([callServerWithRetry('getKkPmDataDetailed',{opdId:row.id,year:currentYear},2),callServerWithRetry('getWorkbookEvidenceFiles',{opdId:row.id,year:currentYear},2)]);
  kkPmEvidenceFiles=Array.isArray(ev?.files)?ev.files:[];
  kkPmStateMap=new Map(); kkPmMetaMap=new Map();
  (Array.isArray(d?.items)?d.items:[]).forEach(item=>kkPmSetState(item.target,item.subunsur,item.paramId,{hasilPengujian:item.hasilPengujian||'',gradeResult:item.gradeResult||'',aoiCluster:item.aoiCluster||'',aoiDesc:item.aoiDesc||'',causeCluster:item.causeCluster||'',causeDesc:item.causeDesc||'',conclusion:item.conclusion||'',note:item.note||'',updatedBy:item.updatedBy||'',updatedAt:Number(item.updatedAt||0)}));
  (Array.isArray(d?.meta)?d.meta:[]).forEach(item=>kkPmMetaMap.set(kkPmMetaKey(item.target),{sectorFocus:item.sectorFocus||'',preparedBy:item.preparedBy||'',preparedDate:item.preparedDate||'',reviewedBy:item.reviewedBy||'',reviewedDate:item.reviewedDate||'',approvedBy:item.approvedBy||'',approvedDate:item.approvedDate||'',updatedAt:Number(item.updatedAt||0)}));
  return d;
}
function kkPmTargetsForRow(row=kkPmCurrentRow){return assessmentAllowedTargets(row||'');}
function kkPmTargetSummary(target){
  const ps=kkPmParamList(target); let evaluated=0,sum=0; const dist={A:0,B:0,C:0,D:0,E:0}; let evidence=0;
  ps.forEach(p=>{const st=kkPmGetState(target,p.subCode,p.paramId); const g=String(st.gradeResult||'').toUpperCase(); if(KK_PM_GRADE_LEVEL[g]){evaluated++; sum+=KK_PM_GRADE_LEVEL[g]; dist[g]++;} evidence+=kkPmLinkedFilesForParam(kkPmCurrentRow,p).length;});
  const total=ps.length; const completion=total?Math.round(evaluated/total*10000)/100:0; const avg= evaluated?Math.round(sum/evaluated*100)/100:0;
  return {target,total,evaluated,pending:Math.max(0,total-evaluated),completion,avgLevel:avg,avgPercent:Math.round(avg/5*10000)/100,dist,evidence};
}
function kkPmOverallSummary(){
  const arr=kkPmTargetsForRow().map(kkPmTargetSummary); const total=arr.reduce((a,x)=>a+x.total,0); const evaluated=arr.reduce((a,x)=>a+x.evaluated,0); const pending=total-evaluated; const sum=arr.reduce((a,x)=>a+x.avgLevel*x.evaluated,0); const avg=evaluated?sum/evaluated:0;
  return {targets:arr,total,evaluated,pending,completion:total?Math.round(evaluated/total*10000)/100:0,avgLevel:Math.round(avg*100)/100,avgPercent:Math.round(avg/5*10000)/100,evidence:arr.reduce((a,x)=>a+x.evidence,0)};
}
function kkPmSummaryCard(label,value,note,cls=''){return `<div class="kk-pm-summary-card ${cls}"><span>${label}</span><strong>${value}</strong><small>${note}</small></div>`;}
function kkPmUpdateSummary(){
  if(!kkPmCurrentRow)return; const s=kkPmOverallSummary(); const structure=Number(getRowStructureProcessBreakdown(kkPmCurrentRow).value||0); const maturity=computedValueOf(kkPmCurrentRow,'nilaiMaturitas'),mri=computedValueOf(kkPmCurrentRow,'mri'),iepk=computedValueOf(kkPmCurrentRow,'iepk'),kap=computedValueOf(kkPmCurrentRow,'nilaiKapabilitasApip');
  const fmt=v=>v==null?'—':v.toFixed(2);
  const el=document.getElementById('kkPmSummary'); if(!el)return;
  el.innerHTML=kkPmSummaryCard('Progress KK PM',`${s.completion.toFixed(2)}%`,`${s.evaluated}/${s.total} parameter telah diberi grade`,'kk-pm-summary-result')+
    kkPmSummaryCard('Rata-rata Level PM',s.avgLevel?s.avgLevel.toFixed(2):'—','A=5 · B=4 · C=3 · D=2 · E=1')+
    kkPmSummaryCard('Evidence Tarikan',String(s.evidence),'file dari Struktur & Proses')+
    kkPmSummaryCard('Nilai Struktur & Proses',structure.toFixed(2),'derived dari Evidence Struktur & Proses')+
    kkPmSummaryCard('Maturitas SPIP',fmt(maturity),'formula workbook · read-only')+
    kkPmSummaryCard('MRI · IEPK · Kap. APIP',`${fmt(mri)} · ${fmt(iepk)} · ${fmt(kap)}`,'formula workbook · read-only');
  const rowEl=document.querySelector(`.kk-pm-table-summary[data-id="${CSS.escape(String(kkPmCurrentRow.id||''))}"]`); if(rowEl)rowEl.innerHTML=`${s.completion.toFixed(2)}%<small>${s.evaluated}/${s.total} parameter</small>`;
  kkPmCurrentRow.kkPmSummary={total:s.total,evaluated:s.evaluated,na:0,pending:s.pending,sum:s.avgLevel,percentage:s.completion,completion:s.completion,status:s.completion>=100?'Selesai':(s.evaluated?'Proses':'Belum')};
}
function kkPmMetaForm(target){
  const m=kkPmGetMeta(target);
  return `<div class="kk-pm-meta-card"><div class="kk-pm-meta-title"><b>Identitas lembar kerja</b><span>mengikuti bagian atas sheet KK3.x</span></div><div class="kk-pm-meta-grid">
    <label>Sektor/Fokus<input data-pm-meta="sectorFocus" data-pm-meta-target="${target}" value="${escapeHtml(m.sectorFocus||'')}"></label>
    <label>Disusun oleh<input data-pm-meta="preparedBy" data-pm-meta-target="${target}" value="${escapeHtml(m.preparedBy||'')}"></label>
    <label>Tanggal<input type="date" data-pm-meta="preparedDate" data-pm-meta-target="${target}" value="${escapeHtml(m.preparedDate||'')}"></label>
    <label>Direviu oleh<input data-pm-meta="reviewedBy" data-pm-meta-target="${target}" value="${escapeHtml(m.reviewedBy||'')}"></label>
    <label>Tanggal<input type="date" data-pm-meta="reviewedDate" data-pm-meta-target="${target}" value="${escapeHtml(m.reviewedDate||'')}"></label>
    <label>Disetujui oleh<input data-pm-meta="approvedBy" data-pm-meta-target="${target}" value="${escapeHtml(m.approvedBy||'')}"></label>
    <label>Tanggal<input type="date" data-pm-meta="approvedDate" data-pm-meta-target="${target}" value="${escapeHtml(m.approvedDate||'')}"></label>
  </div></div>`;
}
function kkPmRenderSummary(){
  const s=kkPmOverallSummary();
  return `<div class="kk-pm-sheet-head"><div><div class="kk-pm-kicker">WORKBOOK-BASED PM</div><h4>Ringkasan Kertas Kerja PM SPIP</h4><p>Struktur mengikuti <b>KK3.1–KK3.4</b> pada workbook. QA APIP hanya menjadi pola interaksi; isi/kriteria PM berasal dari workbook.</p></div></div>
  <div class="kk-pm-target-grid">${s.targets.map(x=>`<button type="button" class="kk-pm-target-card" data-pm-tab-target="${x.target}"><span>${x.target} · ${kkPmTarget(x.target)?.sheet||''}</span><b>${x.evaluated}/${x.total}</b><small>${x.completion.toFixed(2)}% selesai · Avg level ${x.avgLevel?x.avgLevel.toFixed(2):'—'}</small><div class="kk-pm-progress"><i style="width:${x.completion}%"></i></div></button>`).join('')}</div>
  ${kkPmTargetsForRow().map(t=>kkPmMetaForm(t)).join('')}
  <div class="kk-pm-reconcile"><div class="kk-pm-reconcile-head"><b>Rekonsiliasi nilai OPD</b><span>referensi existing — KK PM tidak menimpa nilai ini</span></div><div class="kk-pm-reconcile-grid">
    ${kkPmSummaryCard('Nilai Struktur & Proses',Number(getRowStructureProcessBreakdown(kkPmCurrentRow).value||0).toFixed(2),'berdasarkan level evidence yang diterima dari 43 parameter')}
    ${kkPmSummaryCard('Nilai Maturitas SPIP',computedDisplay(kkPmCurrentRow,'nilaiMaturitas'),'formula workbook · read-only')}
    ${kkPmSummaryCard('MRI',computedDisplay(kkPmCurrentRow,'mri'),'formula workbook · read-only')}
    ${kkPmSummaryCard('IEPK',computedDisplay(kkPmCurrentRow,'iepk'),'formula workbook · read-only')}
    ${kkPmSummaryCard('Kapabilitas APIP',computedDisplay(kkPmCurrentRow,'nilaiKapabilitasApip'),'formula workbook · read-only')}
  </div></div>
  <div class="kk-pm-instruction"><b>Alur utama:</b> pilih KK3.x → Subunsur → parameter → baca 5 Grade A–E → isi Hasil Pengujian + Grade Hasil + AoI/Penyebab → evidence Struktur & Proses muncul otomatis → kesimpulan dan rekap diperbarui otomatis.</div>`;
}
function kkPmRenderGradeRows(p,st){
  return `<div class="kk-pm-grade-table-wrap"><table class="kk-pm-grade-table"><thead><tr><th>Grade</th><th>Kriteria</th><th>Penjelasan</th><th>Cara Pengujian</th><th>Evidence yang Disarankan</th></tr></thead><tbody>${Object.values(p.grades||{}).map(g=>`<tr class="${st.gradeResult===g.grade?'is-selected':''}"><td><span class="kk-pm-grade-pill grade-${g.grade}">${g.grade}</span><b>Level ${g.level}</b><small>${escapeHtml(g.stage||KK_PM_GRADE_STAGE[g.grade]||'')}</small></td><td>${escapeHtml(g.kriteria||'')}</td><td>${escapeHtml(g.penjelasan||'')}</td><td><span class="kk-pm-test-badge">${escapeHtml(g.caraPengujian||'W/D/O')}</span></td><td><ul>${(Array.isArray(g.evidenceDisarankan)?g.evidenceDisarankan:[]).map(e=>`<li>${escapeHtml(e)}</li>`).join('')}</ul></td></tr>`).join('')}</tbody></table></div>`;
}
function kkPmRenderParameter(target,p){
  const st=kkPmGetState(target,p.subCode,p.paramId); const files=kkPmLinkedFilesForParam(kkPmCurrentRow,p); const structureKey=`${p.subCode}|${p.paramId}`; const structureLevel=Number(kkPmCurrentRow.parameterLevels?.[structureKey]||0);
  return `<details class="kk-pm-param-card"><summary><span class="kk-pm-param-no">${escapeHtml(p.subCode)} · ${escapeHtml(String(p.no))}</span><span class="kk-pm-param-desc">${escapeHtml(p.uraianParameter)}</span><span class="kk-pm-param-meta">${st.gradeResult?`Grade ${escapeHtml(st.gradeResult)} · Level ${KK_PM_GRADE_LEVEL[st.gradeResult]}`:'Belum dinilai'} · Evidence ${files.length}${structureLevel?` · S&P ${structureLevel}`:''}</span></summary>
    <div class="kk-pm-param-body">
      <div class="kk-pm-workbook-line"><span><b>Kode</b> ${escapeHtml(p.subCode)}</span><span><b>Subunsur</b> ${escapeHtml(p.subunsur)}</span><span><b>No</b> ${escapeHtml(String(p.no))}</span><span><b>Kode Parameter</b> ${escapeHtml(p.kodeParameter||'')}</span><span><b>MRI</b> ${escapeHtml(p.mri||'-')}</span><span><b>IEPK</b> ${escapeHtml(p.iepk||'-')}</span><span><b>Level S&P existing</b> ${structureLevel||'—'}</span></div>
      <div class="kk-pm-param-title"><b>Uraian Parameter</b><p>${escapeHtml(p.uraianParameter)}</p></div>
      ${kkPmRenderGradeRows(p,st)}
      <div class="kk-pm-input-grid">
        <label class="kk-pm-span-2"><b>Hasil Pengujian</b><textarea rows="4" data-pm-field="hasilPengujian" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}">${escapeHtml(st.hasilPengujian||'')}</textarea></label>
        <label><b>Grade Hasil</b><select data-pm-field="gradeResult" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}"><option value="">— Pilih —</option>${['A','B','C','D','E'].map(g=>`<option value="${g}" ${st.gradeResult===g?'selected':''}>${g} · Level ${KK_PM_GRADE_LEVEL[g]}</option>`).join('')}</select></label>
        <label><b>Kluster AoI</b><input data-pm-field="aoiCluster" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}" value="${escapeHtml(st.aoiCluster||'')}"></label>
        <label class="kk-pm-span-2"><b>Uraian AoI</b><textarea rows="2" data-pm-field="aoiDesc" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}">${escapeHtml(st.aoiDesc||'')}</textarea></label>
        <label><b>Kluster Penyebab</b><input data-pm-field="causeCluster" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}" value="${escapeHtml(st.causeCluster||'')}"></label>
        <label class="kk-pm-span-2"><b>Uraian Penyebab</b><textarea rows="2" data-pm-field="causeDesc" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}">${escapeHtml(st.causeDesc||'')}</textarea></label>
        <label class="kk-pm-span-2"><b>Catatan</b><textarea rows="2" data-pm-field="note" data-pm-target="${target}" data-pm-sub="${escapeHtml(p.subCode)}" data-pm-param="${escapeHtml(p.paramId)}">${escapeHtml(st.note||'')}</textarea></label>
      </div>
      <div class="kk-pm-linked-panel"><div class="kk-pm-linked-head"><b>Evidence Struktur &amp; Proses — Tarikan Otomatis</b><span>${files.length} file</span></div>${kkPmEvidenceHtml(kkPmCurrentRow,p,st.gradeResult||'')}<div class="kk-pm-linked-note">File ini <b>read-only</b>. Upload/replacement tetap dilakukan di kolom Evidence Struktur dan Proses agar satu sumber file digunakan oleh semua workpaper.</div></div>
      <div class="kk-pm-auto-conclusion"><span>Kesimpulan Akhir</span><strong>${escapeHtml(st.gradeResult?`Grade ${st.gradeResult} · Level ${KK_PM_GRADE_LEVEL[st.gradeResult]} · ${KK_PM_GRADE_STAGE[st.gradeResult]}`:'Belum ditetapkan')}</strong></div>
    </div></details>`;
}
function kkPmSubSummary(target,subCode){
  const ps=kkPmParamList(target).filter(p=>p.subCode===subCode);let evaluated=0,sum=0;
  ps.forEach(p=>{const g=String(kkPmGetState(target,p.subCode,p.paramId).gradeResult||'').toUpperCase();if(KK_PM_GRADE_LEVEL[g]){evaluated++;sum+=KK_PM_GRADE_LEVEL[g];}});
  return {total:ps.length,evaluated,pending:Math.max(0,ps.length-evaluated),avg:evaluated?Math.round(sum/evaluated*100)/100:0,completion:ps.length?Math.round(evaluated/ps.length*10000)/100:0};
}
function kkPmUnsurCode(subCode){return String(subCode||'').split('.')[0];}
function kkPmRenderTarget(target){
  if(!kkPmTargetsForRow().includes(String(target).toUpperCase()))return `<div class="kk-pm-empty">${escapeHtml(assessmentTargetLabel(target))} tidak berlaku untuk ${escapeHtml(kkPmCurrentRow?.opd||'OPD')}.</div>`;
  const t=kkPmTarget(target); if(!t)return '<div class="kk-pm-empty">Master target tidak ditemukan.</div>';
  const params=(t.parameters||[]).filter(p=>{
    if(kkPmFilters.unsur!=='all'&&kkPmUnsurCode(p.subCode)!==kkPmFilters.unsur)return false;
    if(kkPmFilters.subunsur!=='all'&&p.subCode!==kkPmFilters.subunsur)return false;
    if(kkPmFilters.search){const q=kkPmFilters.search.toLowerCase();const hay=`${p.subCode} ${p.subunsur} ${p.paramId} ${p.uraianParameter}`.toLowerCase();if(!hay.includes(q))return false;}
    return true;
  });
  const subs=[...new Map((t.parameters||[]).map(p=>[p.subCode,p.subunsur])).entries()];
  const summary=kkPmTargetSummary(target);
  return `<div class="kk-pm-sheet-head"><div><div class="kk-pm-kicker">${escapeHtml(t.sheet||target)}</div><h4>${escapeHtml(t.title||'Penilaian Struktur dan Proses')}</h4><p>${summary.evaluated}/${summary.total} parameter selesai · Rata-rata level ${summary.avgLevel?summary.avgLevel.toFixed(2):'—'} · ${summary.evidence} evidence terhubung</p></div></div>
  ${kkPmMetaForm(target)}
  <div class="kk-pm-filter-bar"><input id="kkPmSearch" value="${escapeHtml(kkPmFilters.search)}" placeholder="Cari kode / subunsur / parameter..."/><select id="kkPmFilterUnsur"><option value="all">Semua Unsur</option>${['1','2','3','4','5'].map(u=>`<option value="${u}" ${kkPmFilters.unsur===u?'selected':''}>Unsur ${u} · ${escapeHtml(SPIP_UNSUR_INFO[u]?.title||'')}</option>`).join('')}</select><select id="kkPmFilterSub"><option value="all">Semua Subunsur</option>${subs.map(([code,name])=>`<option value="${escapeHtml(code)}" ${kkPmFilters.subunsur===code?'selected':''}>${escapeHtml(code)} · ${escapeHtml(name)}</option>`).join('')}</select><span>${params.length} parameter tampil</span></div>
  <div class="kk-pm-subsections">${[...new Set(params.map(p=>p.subCode))].map(sc=>{const name=params.find(p=>p.subCode===sc)?.subunsur||sc;const ps=params.filter(p=>p.subCode===sc);const ss=kkPmSubSummary(target,sc);return `<details class="kk-pm-subsection" open><summary><span class="kk-pm-sub-code">${escapeHtml(sc)}</span><b>${escapeHtml(name)}</b><small>${ss.evaluated}/${ss.total} dinilai · ${ss.completion.toFixed(0)}% · Avg ${ss.avg?ss.avg.toFixed(2):'—'}</small></summary>${ps.map(p=>kkPmRenderParameter(target,p)).join('')}</details>`;}).join('')}</div>`;
}

function kkPmWorkbookSheetByName(name){
  return (kkFullWorkbookManifest?.sheets||[]).find(x=>String(x.sheetName)===String(name));
}
function kkPmWorkbookGid(name){
  return (kkPmWorkbookSheets||[]).find(x=>String(x.title)===String(name))?.sheetId;
}
function kkPmWorkbookUrl(name=''){
  const base=kkPmWorkbookData?.workbookUrl||''; if(!base)return '';
  const gid=kkPmWorkbookGid(name); return gid ? `${base}#gid=${encodeURIComponent(gid)}` : base;
}
function kkPmRenderAllSheets(){
  const allSheets=kkFullWorkbookManifest?.sheets||[];
  const sheets=allSheets.filter(x=>assessmentSheetVisibleForOpd(x.sheetName,kkPmCurrentRow));
  if(!sheets.some(x=>x.sheetName===kkPmSelectedSheet))kkPmSelectedSheet=sheets[0]?.sheetName||'';
  const wb=kkPmWorkbookData||{};
  const scopeNote=assessmentScopeDescription(kkPmCurrentRow);
  const bp4dUrl=bp4dMasterWorkbookUrl();
  const isBp4d=assessmentOrgProfile(kkPmCurrentRow)==='BP4D';
  const strategicLink=!isBp4d?`<div class="kk-pm-workbook-alert"><b>KKE 1.1 Sasaran Strategis Pemda:</b> dikelola satu pintu oleh BP4D/Bappelitbangda agar seluruh OPD mengacu pada master yang sama. ${bp4dUrl?`<a href="${escapeHtml(bp4dUrl)}" target="_blank" rel="noopener"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-external"/></svg> Buka workbook master BP4D</a>`:'Workbook master BP4D belum tertaut; tambahkan/siapkan spreadsheet PM pada OPD BP4D terlebih dahulu.'}</div>`:'';
  const openUrl=kkPmWorkbookUrl(kkPmSelectedSheet||'');
  const current=kkPmWorkbookSheetByName(kkPmSelectedSheet||'');
  const sample=current?.sampleRows||[];
  const preview=current
    ? `<div class="kk-pm-workbook-preview"><div class="kk-pm-workbook-preview-head"><div><div class="kk-pm-kicker">SHEET ${current.order} / ${sheets.length}</div><h4>${escapeHtml(current.sheetName)}</h4><p>${escapeHtml(current.description||'')}</p></div><div class="kk-pm-preview-actions">${openUrl?`<button type="button" class="kk-pm-action-link" data-pm-open-workbook="${escapeHtml(current.sheetName)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-external"/></svg> Buka Sheet Ini</button>`:''}</div></div><div class="kk-pm-preview-meta"><span>Jenis <b>${escapeHtml(current.type==='workpaper'?'Kertas Kerja':'Pendukung/Referensi')}</b></span><span>Dimensi <b>${escapeHtml(current.dimension||'')}</b></span><span>Formula <b>${Number(current.formulaCount||0).toLocaleString('id-ID')}</b></span><span>Mode <b>Lazy-load</b></span></div><div class="kk-pm-sample-rows">${sample.map(r=>`<div class="kk-pm-sample-row"><b>Baris ${r.row}</b><div>${(r.cells||[]).map(c=>`<span><em>${escapeHtml(c[0])}</em> ${escapeHtml(String(c[1]).slice(0,220))}</span>`).join('')}</div></div>`).join('')}</div><div class="kk-pm-workbook-note"><b>Seluruh isi dan formula tetap utuh di Spreadsheet sumber.</b> Sheet besar seperti KK 5.2 tidak dimuat seluruh sel ke browser. Dashboard hanya memuat metadata + preview kecil, lalu operator membuka sheet asli saat perlu mengisi/menelusuri seluruh baris. Ini mencegah lag ketika banyak operator aktif.</div></div>`
    : `<div class="kk-pm-workbook-empty">Pilih sheet dari daftar yang sesuai jenis OPD untuk melihat metadata, preview, dan membuka sheet aslinya.</div>`;
  const workbookReady=!!wb.workbookUrl;
  const sheetCards=`<div class="kk-pm-sheet-group"><div class="kk-pm-sheet-group-title">Sheet tersedia untuk OPD ini · ${sheets.length} sheet</div>${sheets.map(x=>`<button type="button" class="kk-pm-workbook-sheet-card ${kkPmSelectedSheet===x.sheetName?'active':''}" data-pm-sheet="${escapeHtml(x.sheetName)}"><span class="kk-pm-sheet-order">${x.order}</span><div><b>${escapeHtml(x.sheetName)}</b><strong>${escapeHtml(x.description||'')}</strong><small>${escapeHtml(x.phase||'')} · ${escapeHtml(x.type==='workpaper'?'Kertas Kerja':'Pendukung/Referensi')} · ${escapeHtml(x.dimension||'—')} · ${Number(x.formulaCount||0).toLocaleString('id-ID')} formula</small></div><span class="kk-pm-sheet-arrow">→</span></button>`).join('')}</div>`;
  return `<div class="kk-pm-sheet-head"><div><div class="kk-pm-kicker">WORKBOOK SINGLE SOURCE OF TRUTH</div><h4>Seluruh Workbook dari Awal sampai Akhir</h4><p>${escapeHtml(scopeNote)} Workbook terbaru mengikuti template KK PM dengan <b>${sheets.length} sheet yang ditampilkan untuk cakupan OPD ini</b>; master global tetap satu sumber dan data isian per OPD tetap terpisah.</p></div><div class="kk-pm-workbook-overview-actions">${workbookReady?`<button type="button" class="kk-pm-action-link" data-pm-open-workbook=""><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-external"/></svg> Buka Seluruh Workbook</button>`:'<span class="kk-pm-disabled-link">Spreadsheet PM belum dibuat</span>'}</div></div><div class="kk-pm-workbook-alert"><b>Hubungan data:</b> upload tetap dilakukan melalui <b>Evidence Struktur &amp; Proses</b>. Evidence yang memiliki evidenceKey yang sama akan muncul otomatis di KK PM. Nilai Maturitas SPIP, MRI, IEPK, dan Kapabilitas APIP dibaca dari <b>sel formula workbook KKLEAD_SPIP</b> dan tidak tersedia sebagai input manual.</div>${strategicLink}<div class="kk-pm-workbook-layout"><div class="kk-pm-workbook-sheet-list">${sheetCards}</div><div class="kk-pm-workbook-detail">${preview}</div></div>`;
}
function kkPmRenderModal(){
  if(!kkPmCurrentRow)return;const allowed=new Set(kkPmTargetsForRow());
  document.querySelectorAll('#kkPmTabs [data-pm-tab]').forEach(b=>{const target=b.dataset.pmTab;const scoped=/^T[1-4]$/.test(target);b.hidden=scoped&&!allowed.has(target);b.classList.toggle('active',target===kkPmTab);});
  if(/^T[1-4]$/.test(kkPmTab)&&!allowed.has(kkPmTab))kkPmTab='summary';
  kkPmUpdateSummary();const c=document.getElementById('kkPmContent');if(!c)return;
  if(kkPmTab==='allSheets')c.innerHTML=kkPmRenderAllSheets();else if(kkPmTab==='summary')c.innerHTML=kkPmRenderSummary();else if(kkPmTab==='rpjmd')c.innerHTML=kkRpjmdRenderMapping();else if(allowed.has(kkPmTab))c.innerHTML=kkPmRenderTarget(kkPmTab);else c.innerHTML=kkPmRenderSummary();
}
function kkPmReadDomValue(target,sub,paramId,field){return document.querySelector(`#kkPmContent [data-pm-field="${field}"][data-pm-target="${CSS.escape(String(target))}"][data-pm-sub="${CSS.escape(String(sub))}"][data-pm-param="${CSS.escape(String(paramId))}"]`)?.value||'';}
function kkPmCollectDom(target,sub,paramId){
  const get=f=>kkPmReadDomValue(target,sub,paramId,f); return {hasilPengujian:get('hasilPengujian'),gradeResult:get('gradeResult').toUpperCase(),aoiCluster:get('aoiCluster'),aoiDesc:get('aoiDesc'),causeCluster:get('causeCluster'),causeDesc:get('causeDesc'),note:get('note')};
}
function markAssessmentInProgressLocally(opdId){const row=rows.find(r=>String(r.id)===String(opdId));if(!row||['Proses Review','Selesai Verifikasi'].includes(String(row.assessmentStatus||'')))return;row.assessmentStatus='Proses Pengisian';const select=document.querySelector(`#tableBody select[data-id="${CSS.escape(String(opdId))}"][data-field="assessmentStatus"]`);if(select)select.value='Proses Pengisian';updateAssessmentProgress();}
async function kkPmSaveParameter(target,sub,paramId){
  if(!kkPmCurrentRow)return;if(!kkPmTargetsForRow().includes(String(target).toUpperCase()))return kkPmSetStatus(`Target ${target} tidak berlaku untuk ${kkPmCurrentRow.opd}.`, 'error'); const data=kkPmCollectDom(target,sub,paramId); const p=kkPmParamList(target).find(x=>x.subCode===sub&&x.paramId===paramId); if(!p)return;
  const level=KK_PM_GRADE_LEVEL[data.gradeResult]||0; const prev={...kkPmGetState(target,sub,paramId),...data,conclusion:data.gradeResult?`Grade ${data.gradeResult} · Level ${level}`:'Belum ditetapkan',updatedAt:Date.now()}; kkPmSetState(target,sub,paramId,prev);
  const card=document.querySelector(`.kk-pm-param-card details`); // no-op; state drives re-render on the next blur/change if needed
  try{
    kkPmSetStatus('Menyimpan perubahan KK PM SPIP...');
    const d=await callServerWithRetry('saveKkPmItem',{opdId:kkPmCurrentRow.id,year:currentYear,target,subunsur:sub,paramId,...data,updatedBy:''},3);
    if(d?.item)kkPmSetState(target,sub,paramId,d.item);markAssessmentInProgressLocally(kkPmCurrentRow.id); kkPmSetStatus('Tersimpan otomatis.','success'); kkPmUpdateSummary();
  }catch(err){kkPmSetStatus('Gagal menyimpan KK PM: '+(err.message||err),'error');}
}
function kkPmScheduleSave(target,sub,paramId){const key=kkPmStateKey(target,sub,paramId);clearTimeout(kkPmSaveTimers.get(key));kkPmSaveTimers.set(key,setTimeout(()=>{kkPmSaveTimers.delete(key);kkPmSaveParameter(target,sub,paramId);},500));}
function kkPmCollectMeta(target){const out={};document.querySelectorAll(`#kkPmContent [data-pm-meta-target="${CSS.escape(String(target))}"][data-pm-meta]`).forEach(el=>{out[el.dataset.pmMeta]=el.value||'';});return out;}
function kkPmScheduleMetaSave(target){if(!kkPmTargetsForRow().includes(String(target).toUpperCase()))return;const key=String(target);clearTimeout(kkPmMetaSaveTimers.get(key));kkPmMetaSaveTimers.set(key,setTimeout(async()=>{kkPmMetaSaveTimers.delete(key);const meta=kkPmCollectMeta(target);kkPmMetaMap.set(key,meta);try{await callServerWithRetry('saveKkPmMeta',{opdId:kkPmCurrentRow.id,year:currentYear,target,...meta},3);markAssessmentInProgressLocally(kkPmCurrentRow.id);kkPmSetStatus('Identitas lembar kerja tersimpan.','success');}catch(err){kkPmSetStatus('Gagal menyimpan identitas: '+(err.message||err),'error');}},500));}
function kkPmExportCellValue(aoa,rowIndex,col,value,link){if(!link){aoa.push(value);return;} }

async function createKkPmWorkbookForCurrentRow(options={}){
  if(!kkPmCurrentRow)return null;
  const btn=document.getElementById('kkPmSyncWorkbook');
  if(btn)btn.disabled=true;
  kkPmSetStatus('Memeriksa master terbaru dan menautkan workbook PM yang sesuai…');
  try{
    const d=await callServerWithRetry('createKkPmSheets',{opdId:kkPmCurrentRow.id,year:currentYear,opd:kkPmCurrentRow.opd||'OPD'},2);
    kkPmWorkbookData=d?.kkPmData||{};
    kkPmWorkbookSheets=Array.isArray(d?.sheets)?d.sheets:[];
    kkPmWorkbookNeedsSync=false;kkPmWorkbookSyncReason='';
    kkPmCurrentRow.kkPmData={...(kkPmCurrentRow.kkPmData||{}),workbook:kkPmWorkbookData};
    const idx=rows.findIndex(r=>String(r.id)===String(kkPmCurrentRow.id));
    if(idx>=0)rows[idx].kkPmData={...(rows[idx].kkPmData||{}),workbook:kkPmWorkbookData};
    // Refresh authoritative D1 link after the write, avoiding a stale URL kept by another tab.
    const verified=await callServerWithRetry('getKkPmSheets',{opdId:kkPmCurrentRow.id,year:currentYear,forceRefresh:true},1);
    if(verified?.needsSync)throw new Error(verified.needsSyncReason||'Tautan workbook masih belum sesuai master PM terbaru setelah sinkronisasi.');
    kkPmWorkbookData=verified?.kkPmData||kkPmWorkbookData;
    kkPmWorkbookSheets=Array.isArray(verified?.sheets)?verified.sheets:kkPmWorkbookSheets;
    kkPmCurrentRow.kkPmData={...(kkPmCurrentRow.kkPmData||{}),workbook:kkPmWorkbookData};
    if(idx>=0)rows[idx].kkPmData={...(rows[idx].kkPmData||{}),workbook:kkPmWorkbookData};
    await syncKkComputedValues(kkPmCurrentRow,false);
    render();updateKpisLocal();
    const replaced=d?.syncDisposition==='created';
    kkPmSetStatus(replaced?'Workbook baru dari master PM terbaru sudah ditautkan. Workbook lama tetap tersimpan untuk pemulihan.':'Workbook PM telah diverifikasi dan masih sesuai master terbaru.','success');
    kkPmRenderModal();
    return verified;
  }catch(err){
    kkPmWorkbookNeedsSync=true;kkPmWorkbookSyncReason=err?.message||String(err);
    kkPmSetStatus(' Sinkronisasi belum berhasil: '+kkPmWorkbookSyncReason+'Workbook lama tidak dihapus; tautan lama tidak akan dibuka otomatis.','error');
    throw err;
  }finally{if(btn)btn.disabled=false;}
}
async function openLatestKkPmWorkbook(sheetName=''){
  if(!kkPmCurrentRow||kkPmWorkbookOpenBusy)return;
  // Open synchronously from the click handler so browsers do not block the eventual URL.
  const newTab=window.open('about:blank','_blank');
  kkPmWorkbookOpenBusy=true;
  const openBtn=document.getElementById('kkPmOpenWorkbook');
  if(openBtn)openBtn.disabled=true;
  try{
    kkPmSetStatus('Memeriksa tautan workbook terbaru di server…');
    let data=await callServerWithRetry('getKkPmSheets',{opdId:kkPmCurrentRow.id,year:currentYear,forceRefresh:true},2);
    if(data?.needsSync){
      kkPmSetStatus(' '+(data.needsSyncReason||'Workbook belum terbaru')+' Menjalankan sinkronisasi sebelum membuka…');
      await createKkPmWorkbookForCurrentRow();
      data=await callServerWithRetry('getKkPmSheets',{opdId:kkPmCurrentRow.id,year:currentYear,forceRefresh:true},1);
    }
    if(data?.needsSync)throw new Error(data.needsSyncReason||'Workbook masih belum sesuai master PM terbaru.');
    const wb=data?.kkPmData||{};
    let url=wb.workbookUrl||(wb.workbookSpreadsheetId?`https://docs.google.com/spreadsheets/d/${encodeURIComponent(wb.workbookSpreadsheetId)}/edit`:'');
    if(!url)throw new Error('Server belum memiliki tautan Google Spreadsheet PM untuk OPD/tahun ini.');
    if(sheetName){
      const exactSheet=(data.sheets||[]).find(x=>String(x.title||'')===String(sheetName));
      if(!exactSheet)throw new Error(`Tab ${sheetName} tidak ditemukan pada workbook PM terbaru; tautan sheet lama tidak dibuka.`);
      if(exactSheet.sheetId!==undefined&&exactSheet.sheetId!==null)url+=`#gid=${encodeURIComponent(exactSheet.sheetId)}`;
    }
    kkPmWorkbookData=wb;kkPmWorkbookSheets=Array.isArray(data.sheets)?data.sheets:kkPmWorkbookSheets;kkPmWorkbookNeedsSync=false;kkPmWorkbookSyncReason='';
    kkPmCurrentRow.kkPmData={...(kkPmCurrentRow.kkPmData||{}),workbook:wb};
    const idx=rows.findIndex(r=>String(r.id)===String(kkPmCurrentRow.id));if(idx>=0)rows[idx].kkPmData={...(rows[idx].kkPmData||{}),workbook:wb};
    kkPmSetStatus('Tautan resmi dari server sudah diperiksa. Membuka workbook PM terbaru…','success');kkPmRenderModal();
    if(newTab&&!newTab.closed)newTab.location.replace(url);else window.open(url,'_blank','noopener,noreferrer');
  }catch(err){
    if(newTab&&!newTab.closed)newTab.close();
    kkPmSetStatus(' Spreadsheet tidak dibuka karena tautan terbaru belum tervalidasi: '+(err?.message||err)+'Periksa GOOGLE_SHEETS_PM_TEMPLATE_ID, izin Google Drive, semua tab inti, dan formula master. File lama tetap aman.','error');
  }finally{kkPmWorkbookOpenBusy=false;if(openBtn)openBtn.disabled=false;}
}
async function exportKkPmFullWorkbook(){
  if(!kkPmCurrentRow)return; kkPmSetStatus('Menyiapkan export workbook lengkap...');
  try{const response=await fetch('/myCloudinaryHandler',{method:'POST',headers:{'Content-Type':'application/json','X-Kawal-Tab-Session':kawalTabSession()},body:JSON.stringify({action:'exportKkPmWorkbook',opdId:kkPmCurrentRow.id,year:currentYear})}); if(!response.ok){const tx=await response.text();throw new Error(tx||`HTTP ${response.status}`);} const blob=await response.blob();const name=`${(kkPmCurrentRow.opd||'OPD').replace(/[\\/:*?"<>|]/g,' ').trim().substring(0,65)||'OPD'}-${currentYear}-KK-PM-SPIP-FULL.xlsx`;const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1500);kkPmSetStatus('Export workbook lengkap berhasil.','success');}catch(err){kkPmSetStatus('Export workbook lengkap gagal: '+(err.message||err),'error');}
}
async function exportKkPmExcel(){
  if(!kkPmCurrentRow||!kkPmMaster)return kkPmSetStatus('Export Excel tidak tersedia.','error');
  try{
    kkPmSetStatus('Memuat pustaka ekspor Excel...');
    await ensureExportLibrary('XLSX');
    const wb=XLSX.utils.book_new(); const s=kkPmOverallSummary();
    const recap=[['KERTAS KERJA PM SPIP',''],['OPD',kkPmCurrentRow.opd||''],['Tahun',currentYear],[],['Target','Total Parameter','Dinilai','Pending','Progress','Rata-rata Level','Evidence Terhubung'],...s.targets.map(x=>[x.target,x.total,x.evaluated,x.pending,x.completion,x.avgLevel||'',x.evidence])];
    recap.push([],['Nilai Existing','Nilai'],['Nilai Struktur & Proses',Number(getRowStructureProcessBreakdown(kkPmCurrentRow).value||0)],['Nilai Maturitas SPIP',computedValueOf(kkPmCurrentRow,'nilaiMaturitas')??''],['MRI',computedValueOf(kkPmCurrentRow,'mri')??''],['IEPK',computedValueOf(kkPmCurrentRow,'iepk')??''],['Nilai Kapabilitas APIP',computedValueOf(kkPmCurrentRow,'nilaiKapabilitasApip')??'']);
    const wsRecap=XLSX.utils.aoa_to_sheet(recap);wsRecap['!cols']=[{wch:24},{wch:18},{wch:14},{wch:14},{wch:14},{wch:18},{wch:24}];wsRecap['!freeze']={xSplit:0,ySplit:5};XLSX.utils.book_append_sheet(wb,wsRecap,'Rekap PM');
    if(kkRpjmdMaster){
      const rp=[['PEMETAAN KERTAS KERJA DENGAN RPJMD MAHAKAM ULU 2025–2029'],['Sumber','Perda Kabupaten Mahakam Ulu Nomor 1 Tahun 2026 · Bab III · Tabel 3.6 · hlm. tercetak 195–198'],['Visi',kkRpjmdMaster.vision||''],[],['Kertas Kerja','Kode Sasaran','Nama Sasaran RPJMD','Uraian Keterkaitan','Status Verifikasi','Verifikator','Catatan Verifikasi','Waktu Pembaruan']];
      KK_RPJMD_WORKPAPERS.forEach(w=>{const m=kkRpjmdMappings.get(w.code)||{};const codes=Array.isArray(m.goalCodes)?m.goalCodes:[];if(!codes.length){rp.push([w.title,'','','',m.status||'Belum Diajukan',m.verifierName||'',m.verifierNote||'',m.updatedAt?new Date(m.updatedAt).toLocaleString('id-ID'):'']);return;}codes.forEach(code=>{const g=kkRpjmdGoals().find(x=>x.code===code);rp.push([w.title,code,g?.name||'',m.rationale||'',m.status||'Belum Diajukan',m.verifierName||'',m.verifierNote||'',m.updatedAt?new Date(m.updatedAt).toLocaleString('id-ID'):'']);});});
      const wr=XLSX.utils.aoa_to_sheet(rp);wr['!cols']=[{wch:32},{wch:12},{wch:55},{wch:65},{wch:22},{wch:24},{wch:55},{wch:24}];wr['!freeze']={xSplit:0,ySplit:5};XLSX.utils.book_append_sheet(wb,wr,'Pemetaan RPJMD');
    }
    kkPmTargetsForRow().forEach(target=>{
      const rowsOut=[['OPD',kkPmCurrentRow.opd||'','Tahun',currentYear,'Target',target],[],['Kode','Uraian Subunsur','No','Uraian Parameter','Kode Parameter','MRI','IEPK','Grade','Kriteria','Penjelasan','Cara Pengujian','Hasil Pengujian','Grade Hasil','Kluster AoI','Uraian AoI','Kluster Penyebab','Uraian Penyebab','Kesimpulan Akhir','Evidence Disarankan','Evidence Struktur & Proses']];
      kkPmParamList(target).forEach(p=>{
        const st=kkPmGetState(target,p.subCode,p.paramId);
        Object.values(p.grades||{}).forEach((g,i)=>{
          const files=kkPmLinkedFilesForParam(kkPmCurrentRow,p).filter(f=>f.grade===g.grade);
          const evidence=Array.isArray(g.evidenceDisarankan)?g.evidenceDisarankan.join(' | '):'';
          const links=files.map(f=>f.url||f.name).join(' | ');
          rowsOut.push([p.subCode,p.subunsur,p.no,p.uraianParameter,p.kodeParameter||'',p.mri||'-',p.iepk||'-',g.grade,g.kriteria||'',g.penjelasan||'',g.caraPengujian||'',i===0?st.hasilPengujian||'':'',i===0?st.gradeResult||'':'',i===0?st.aoiCluster||'':'',i===0?st.aoiDesc||'':'',i===0?st.causeCluster||'':'',i===0?st.causeDesc||'':'',i===0?(st.gradeResult?`Grade ${st.gradeResult} · Level ${KK_PM_GRADE_LEVEL[st.gradeResult]}`:''):'',evidence,links]);
        });
      });
      const ws=XLSX.utils.aoa_to_sheet(rowsOut);ws['!freeze']={xSplit:0,ySplit:3};ws['!cols']=[{wch:10},{wch:32},{wch:8},{wch:62},{wch:16},{wch:8},{wch:8},{wch:8},{wch:60},{wch:68},{wch:18},{wch:55},{wch:12},{wch:20},{wch:35},{wch:20},{wch:35},{wch:24},{wch:45},{wch:42}];XLSX.utils.book_append_sheet(wb,ws,`KK3.${target.slice(1)} ${target}`);
    });
    const safe=(kkPmCurrentRow.opd||'OPD').replace(/[\\/:*?"<>|]/g,' ').trim().substring(0,65)||'OPD'; XLSX.writeFile(wb,`${safe}-${currentYear}-KK-PM-SPIP.xlsx`);kkPmSetStatus('Export Excel berhasil: Rekap + KK3.1–KK3.4.','success');
  }catch(err){kkPmSetStatus('Export gagal: '+(err.message||err),'error');}
}
const KK_PM_BULK_RETRY_STORAGE_KEY='kawal-spip-kkpm-bulk-retry-v1';
let kkPmBulkRetryMemoryState=null;
let kkPmBulkRefreshRunning=false;
function kkPmNormalizeSpreadsheetId(value){
  const text=String(value||'').trim();
  if(!text)return '';
  const urlMatch=text.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/i);
  if(urlMatch)return urlMatch[1];
  const bare=text.match(/^([A-Za-z0-9_-]{20,})$/);
  return bare?bare[1]:text;
}
function kkPmReadBulkRetryState(){
  try{const raw=localStorage.getItem(KK_PM_BULK_RETRY_STORAGE_KEY);if(raw){const parsed=JSON.parse(raw);if(parsed&&typeof parsed==='object'){kkPmBulkRetryMemoryState=parsed;return parsed;}}}catch{}
  return kkPmBulkRetryMemoryState;
}
function kkPmWriteBulkRetryState(state){
  kkPmBulkRetryMemoryState=state&&typeof state==='object'?{...state,updatedAt:Date.now()}:null;
  try{if(kkPmBulkRetryMemoryState)localStorage.setItem(KK_PM_BULK_RETRY_STORAGE_KEY,JSON.stringify(kkPmBulkRetryMemoryState));else localStorage.removeItem(KK_PM_BULK_RETRY_STORAGE_KEY);}catch{}
  kkPmUpdateBulkRetryButtons();
  return kkPmBulkRetryMemoryState;
}
function kkPmBulkRetryStatePending(state=kkPmReadBulkRetryState()){
  return Boolean(state&&String(state.year)===String(currentYear)&&(state.retryAll||state.pendingPemda||(Array.isArray(state.pendingIds)&&state.pendingIds.length>0)));
}
function kkPmBulkRetryPendingCount(state=kkPmReadBulkRetryState()){
  if(!kkPmBulkRetryStatePending(state))return 0;
  if(state.retryAll)return 'semua';
  return (state.pendingPemda?1:0)+(Array.isArray(state.pendingIds)?state.pendingIds.length:0);
}
function kkPmUpdateBulkRetryButtons(){
  const state=kkPmReadBulkRetryState();
  const role=String(currentUser?.role||'').toLowerCase();
  const allowed=['admin','irban'].includes(role);
  const pending=allowed&&kkPmBulkRetryStatePending(state)&&!kkPmBulkRefreshRunning;
  const count=kkPmBulkRetryPendingCount(state);
  for(const id of ['pemdaPmTemplateRetry','kkPmMasterRetryAndSync']){
    const button=document.getElementById(id);if(!button)continue;
    button.disabled=!pending;
    button.textContent=state&&pending?`Retry / Lanjutkan Pembaruan (${count}${count==='semua'?'OPD':' tertunda'})`:'Retry / Lanjutkan Pembaruan';
  }
}

function kkPmMasterUpdateStatus(message,state=''){
  const el=document.getElementById('kkPmMasterUpdateStatus');if(el){el.textContent=message||'';el.className='kk-pm-account-master-status'+(state?' '+state:'');}
}
async function loadKkPmAccountTemplateConfig({force=false}={}){
  const input=document.getElementById('kkPmMasterIdInput');if(!input)return;
  const panel=input.closest('.kk-pm-account-master-panel');
  const role=String(currentUser?.role||'').toLowerCase();
  const allowed=['admin','irban'].includes(role);
  kkPmUpdateBulkRetryButtons();
  if(panel)panel.hidden=!allowed;
  if(!allowed)return;
  try{
    const config=await callServerWithRetry('getKkPmTemplateConfig',{},2);
    if(force||!input.value||!input.dataset.dirty)input.value=String(config.spreadsheetId||'');
    const updated=config.updatedAt?` · diperbarui ${new Date(config.updatedAt).toLocaleString('id-ID')}${config.updatedBy?' oleh '+config.updatedBy:''}`:'';
    kkPmMasterUpdateStatus(`Master aktif: ${config.spreadsheetId||'belum dikonfigurasi'}${updated}. Profil: ${config.validationProfile||'belum divalidasi'}. Hanya akun Pemda/Irban dapat mengganti master dan memperbarui seluruh workbook.`,'success');
    input.dataset.currentMaster=String(config.spreadsheetId||'');
  }catch(err){kkPmMasterUpdateStatus('Gagal membaca ID master aktif: '+(err.message||err),'error');throw err;}
}
async function updateKkPmAccountMasterAndWorkbook({retryOnly=false}={}){
  const role=String(currentUser?.role||'').toLowerCase();
  if(!['admin','irban'].includes(role))return kkPmMasterUpdateStatus('Aksi ini khusus akun Pemda (Super Admin Daerah) dan Irban.','error');
  const input=document.getElementById('kkPmMasterIdInput');
  const state=kkPmReadBulkRetryState();
  let submitted='';
  if(retryOnly){
    if(!kkPmBulkRetryStatePending(state))return kkPmMasterUpdateStatus('Tidak ada pembaruan tertunda untuk tahun aktif. Jalankan Validasi ID & Perbarui Semua Workbook jika ingin memulai pembaruan baru.','error');
    submitted=String(state.masterId||'').trim();
    if(!submitted)return kkPmMasterUpdateStatus('ID master dari proses tertunda tidak tersimpan. Jalankan kembali validasi master untuk memulai proses baru.','error');
    const fieldId=kkPmNormalizeSpreadsheetId(input?.value||'');
    if(fieldId&&fieldId!==kkPmNormalizeSpreadsheetId(submitted))return kkPmMasterUpdateStatus('ID master pada formulir berbeda dari proses yang tertunda. Gunakan ID master yang tersimpan atau mulai pembaruan baru setelah memvalidasi ID baru.','error');
    if(!await window.kawalConfirmSpreadsheet({title:'Lanjutkan Pembaruan Master?',description:`Master ${submitted} · Tahun ${currentYear}`,detail:'Hanya workbook Pemda/OPD yang belum selesai akan dicoba kembali. Workbook yang telah berhasil dilewati.',confirmText:'Ya, Lanjutkan'}))return;
  }else{
    submitted=String(input?.value||'').trim();
    if(!submitted)return kkPmMasterUpdateStatus('Masukkan ID atau URL Google Sheets master terlebih dahulu.','error');
    if(!await window.kawalConfirmSpreadsheet({title:'Perbarui Master Semua Workbook?',description:`Master seluruh OPD · Tahun ${currentYear}`,detail:'Tindakan ini memperbarui master global, workbook Pemda dan seluruh OPD, serta mirror XLSX R2. Workbook lama disimpan sebagai riwayat pemulihan; evidence R2 tidak dihapus.',confirmText:'Ya, Perbarui Semua'}))return;
  }
  const button=document.getElementById(retryOnly?'kkPmMasterRetryAndSync':'kkPmMasterUpdateAndSync');
  if(button)button.disabled=true;
  try{
    const dashboardInput=document.getElementById('pemdaPmTemplateId');
    if(dashboardInput){dashboardInput.value=submitted;dashboardInput.dataset.dirty='1';}
    kkPmMasterUpdateStatus(retryOnly?'Melanjutkan pembaruan yang tertunda; workbook yang sudah berhasil akan dilewati…':'Memvalidasi master, lalu memperbarui workbook Pemda dan seluruh OPD…');
    const result=await refreshPemdaPmWorkbooks({bulk:true,masterId:submitted,throwOnError:true,accountModal:true,retryOnly});
    if(input){input.value=result?.config?.spreadsheetId||submitted;input.dataset.currentMaster=String(result?.config?.spreadsheetId||submitted);delete input.dataset.dirty;}
    kkPmMasterUpdateStatus(`Selesai. OPD berhasil diproses: ${result?.updatedOpd||0}/${result?.totalOpd||0}; kegagalan workbook ${result?.failedOpd?.length||0}; kegagalan mirror R2 ${result?.failedR2?.length||0}; kegagalan arsip Drive ${result?.failedDriveArchive?.length||0}; tertunda ${kkPmBulkRetryPendingCount()||0}.`,(result?.ok?'success':'error'));
  }catch(err){kkPmMasterUpdateStatus((retryOnly?'Retry belum tuntas: ':'Pembaruan gagal: ')+(err.message||err)+'. Status tertunda disimpan; gunakan Retry setelah penyebab error/kuota teratasi.','error');}
  finally{if(button)button.disabled=false;kkPmUpdateBulkRetryButtons();}
}

async function openKkPmModal(id){
  const row=rows.find(r=>String(r.id)===String(id)); if(!row)return; kkPmCurrentRow=row;kkPmEditingRowId=row.id;kkPmTab='allSheets';kkPmSelectedSheet='FAQ';kkPmFilters={search:'',unsur:'all',subunsur:'all'};const modal=document.getElementById('kkPmModal');if(!modal)return;
  document.getElementById('kkPmModalOpdName').textContent=`${row.opd||'Tanpa Nama'} · Tahun ${currentYear}`;modal.classList.add('active');kkPmSetStatus('Memuat workbook lengkap, PM detail, evidence terhubung, dan nilai formula...');
  const masterPanel=document.querySelector('.kk-pm-account-master-panel');if(masterPanel)masterPanel.hidden=!['admin','irban'].includes(String(currentUser?.role||'').toLowerCase());
  loadKkPmAccountTemplateConfig().catch(()=>{});
  try{
    const results=await Promise.all([ensureKkPmMasterLoaded(true),ensureKkRpjmdMasterLoaded(),loadKkPmData(row),loadKkPmWorkbookData(row),loadKkRpjmdMappings(row),syncKkComputedValues(row,false)]);
    const workbookState=results[3]||{};
    if(workbookState.needsSync||kkPmWorkbookNeedsSync){
      kkPmSetStatus(' '+(workbookState.needsSyncReason||kkPmWorkbookSyncReason||'Workbook PM perlu diperbarui dari master terbaru.')+' Tekan “Buka Spreadsheet PM” untuk membuat/menautkan workbook yang sudah tervalidasi. Workbook lama disimpan untuk pemulihan.','error');
    }else if(kkPmMaster?.liveSourceStatus?.live===true){
      kkPmSetStatus('Data KK PM siap; master live berhasil diperbarui dari Google Sheets. Sheet dan target ditampilkan sesuai OPD.','success');
    }else{
      const detail=String(kkPmMaster?.liveSourceStatus?.message||'Google Sheets master belum mengembalikan data live.');
      kkPmSetStatus(`Data KK PM ditampilkan dari snapshot lokal karena refresh master live gagal. Jangan gunakan sebagai konfirmasi bahwa master terbaru sudah tersinkron. Detail: ${detail}`,'error');
    }
    kkPmRenderModal();
  }catch(err){kkPmSetStatus('Gagal memuat KK PM SPIP: '+(err.message||err),'error');kkPmRenderModal();}
}

function closeKkPmModal(){document.getElementById('kkPmModal')?.classList.remove('active');kkPmEditingRowId=null;kkPmCurrentRow=null;kkPmWorkbookData=null;kkPmWorkbookSheets=[];kkPmSelectedSheet='';kkPmStateMap=new Map();kkPmMetaMap=new Map();kkPmSaveTimers.forEach(t=>clearTimeout(t));kkPmSaveTimers.clear();kkPmMetaSaveTimers.forEach(t=>clearTimeout(t));kkPmMetaSaveTimers.clear();}

document.getElementById('kkPmMasterReload')?.addEventListener('click',()=>loadKkPmAccountTemplateConfig({force:true}).catch(()=>{}));
document.getElementById('kkPmMasterIdInput')?.addEventListener('input',e=>{e.target.dataset.dirty='1';});
document.getElementById('kkPmMasterUpdateAndSync')?.addEventListener('click',()=>updateKkPmAccountMasterAndWorkbook({retryOnly:false}));
document.getElementById('kkPmMasterRetryAndSync')?.addEventListener('click',()=>updateKkPmAccountMasterAndWorkbook({retryOnly:true}));

document.addEventListener('click',e=>{
  const sheet=e.target.closest('#kkPmContent [data-pm-sheet]'); if(sheet){kkPmSelectedSheet=sheet.dataset.pmSheet||''; kkPmTab='allSheets'; kkPmRenderModal(); return;}
  const openW=e.target.closest('#kkPmOpenWorkbook'); if(openW){openLatestKkPmWorkbook();return;}
  const openSheet=e.target.closest('#kkPmContent [data-pm-open-workbook]'); if(openSheet){openLatestKkPmWorkbook(openSheet.dataset.pmOpenWorkbook||'');return;}
  const syncW=e.target.closest('#kkPmSyncWorkbook'); if(syncW){createKkPmWorkbookForCurrentRow().catch(()=>{}); return;}
  const expFull=e.target.closest('#kkPmExportFull'); if(expFull){exportKkPmFullWorkbook(); return;}
  const tab=e.target.closest('#kkPmTabs [data-pm-tab]');if(tab){kkPmTab=tab.dataset.pmTab;kkPmFilters={search:'',unsur:'all',subunsur:'all'};kkPmRenderModal();return;}
  const rpjmdSave=e.target.closest('[data-rpjmd-save]');if(rpjmdSave){kkRpjmdSaveMapping(rpjmdSave.dataset.rpjmdSave);return;}
  const rpjmdVerify=e.target.closest('[data-rpjmd-verify]');if(rpjmdVerify){kkRpjmdVerifyMapping(rpjmdVerify.dataset.rpjmdVerify,rpjmdVerify.dataset.rpjmdDecision);return;}
  const targetBtn=e.target.closest('#kkPmContent [data-pm-tab-target]');if(targetBtn){kkPmTab=targetBtn.dataset.pmTabTarget;kkPmFilters={search:'',unsur:'all',subunsur:'all'};kkPmRenderModal();return;}
  const exp=e.target.closest('#kkPmExport');if(exp){exportKkPmExcel();return;}
  const btn=e.target.closest('.btn-kk-pm-spip');if(btn){openKkPmModal(btn.dataset.id);return;}
});
document.addEventListener('change',e=>{
  const field=e.target.closest('#kkPmContent [data-pm-field]');if(field){kkPmScheduleSave(field.dataset.pmTarget,field.dataset.pmSub,field.dataset.pmParam);return;}
  const meta=e.target.closest('#kkPmContent [data-pm-meta]');if(meta){kkPmScheduleMetaSave(meta.dataset.pmMetaTarget);return;}
  if(e.target.id==='kkPmFilterUnsur'||e.target.id==='kkPmFilterSub'){
    if(e.target.id==='kkPmFilterUnsur'){kkPmFilters.unsur=e.target.value;kkPmFilters.subunsur='all';}else kkPmFilters.subunsur=e.target.value;kkPmRenderModal();
  }
});
document.addEventListener('blur',e=>{
  const field=e.target.closest?.('#kkPmContent [data-pm-field]');if(field){kkPmScheduleSave(field.dataset.pmTarget,field.dataset.pmSub,field.dataset.pmParam);return;}
  const meta=e.target.closest?.('#kkPmContent [data-pm-meta]');if(meta)kkPmScheduleMetaSave(meta.dataset.pmMetaTarget);
},true);
document.addEventListener('input',e=>{if(e.target.id==='kkPmSearch'){kkPmFilters.search=e.target.value||'';clearTimeout(window.__kkPmSearchTimer);window.__kkPmSearchTimer=setTimeout(()=>kkPmRenderModal(),180);}});
document.getElementById('kkPmClose')?.addEventListener('click',closeKkPmModal);document.getElementById('kkPmCloseFooter')?.addEventListener('click',closeKkPmModal);

document.addEventListener('click',function(e){
  const close=e.target.closest('#sheetLinksClose,#sheetLinksCancel');
  if(close){closeSpreadsheetModal();return;}
  const refresh=e.target.closest('#sheetLinksRefresh');
  if(refresh){const row=rows.find(r=>r.id===sheetLinksEditingRowId);if(row){sheetLinksSetStatus('Memuat ulang link…');loadSheetLinksForRow(row).then(()=>sheetLinksSetStatus('Link diperbarui.','success'));}return;}
  const create=e.target.closest('#sheetLinksCreate');
  if(create){if(document.getElementById('sheetLinksModal')?.dataset.mode==='rtp')createRtpSheetLinksForCurrentRow(false);else createSheetLinksForCurrentRow(false);return;}
  const btn=e.target.closest('button');
  if(!btn)return;
  if(btn.classList.contains('btn-edit-name')) openEditNameModal(btn.getAttribute('data-id'));
  else if(btn.classList.contains('btn-detail')) openWorkbookEvidenceModal(btn.getAttribute('data-id'));
  else if(btn.classList.contains('btn-kk')) openSpreadsheetModal(btn.getAttribute('data-id'));
  else if(btn.classList.contains('btn-report-pm')) openReportUploadModal(btn.getAttribute('data-id'),'pm_spip');
  else if(btn.classList.contains('btn-kk-rtp')) openKkRtp(btn.getAttribute('data-id'));
  else if(btn.classList.contains('btn-report-rr')) openReportUploadModal(btn.getAttribute('data-id'),'rr_rtp');
  else if(btn.classList.contains('btn-rtp-evidence')) openRtpEvidenceModal(btn.getAttribute('data-id'));
  else if(btn.classList.contains('btn-lhe-followup')) openLheFollowupModal(btn.getAttribute('data-id'));
  else if(btn.classList.contains('evidence-preview-btn')||btn.classList.contains('file-name-preview')) openEvidencePreview({opdId:btn.dataset.opdId,uploadId:btn.dataset.uploadId,scope:btn.dataset.previewScope||'opd',fileName:btn.dataset.fileName||'Evidence',fileType:btn.dataset.fileType||'application/octet-stream'});
  else if(btn.classList.contains('evidence-workflow-btn')) openEvidenceWorkflowModal({opdId:btn.dataset.opdId,uploadId:btn.dataset.uploadId,fileName:btn.dataset.fileName||'Evidence'});
  else if(btn.classList.contains('del-btn')) openConfirmModal(btn.getAttribute('data-id'));
});


// ====== TINDAK LANJUT LHE SPIP (tahun berjalan + tahun sebelumnya) ======
function lheYearPair(){const y=Number(currentYear)||new Date().getFullYear();return {current:String(y),previous:String(y-1),calendarCurrent:String(new Date().getFullYear()),calendarPrevious:String(new Date().getFullYear()-1),label:`${y} / ${y-1}`};}
function lheMapDueDateToTargetYear(rawDate,sourceYear,targetYear){const target=String(targetYear);if(!/^\d{4}$/.test(target))return String(rawDate||'');return String(rawDate||'').replace(/\b(?:19|20)\d{2}\b/g,()=>target).replace(/\btahun berjalan\b/gi,target).replace(/\btahun berikutnya\b/gi,String(Number(target)+1));}
function lheRefreshYearLabels(){const years=lheYearPair();const target=lheField('lheTargetYear');if(target)target.value=years.current;const banner=lheField('lheFollowupYearLabel');if(banner)banner.textContent=`Tahun Anggaran tindak lanjut: ${years.current} (otomatis mengikuti Tahun Anggaran aktif aplikasi).`;const modalTitle=lheField('lheFollowupOpdName');if(modalTitle){const row=rows.find(r=>String(r.id)===String(lheUi.opdId));modalTitle.textContent=`${row?.opd||'Tanpa Nama'} · Tahun ${years.current}`;}if(lheUi?.templateDueDateAuto){const select=lheField('lheTemplateSelect'),t=select&&select.value!==''?lheUi.templates[Number(select.value)]:null,due=lheField('lheDueDate');if(t&&due&&due.value===lheUi.templateDueDateValue){due.value=lheMapDueDateToTargetYear(t.dueDate,years.current,years.current);lheUi.templateDueDateValue=due.value;}}}
const lheUi={opdId:null,items:[],templates:[],templateLoaded:false,editingId:null,selectedFollowupId:null,templateDueDateAuto:false,templateDueDateValue:''};
function lheStatus(message,type=''){const el=document.getElementById('lheFollowupStatus');if(!el)return;el.textContent=message||'';el.className='sheet-links-status'+(type?' '+type:'');el.style.display=message?'block':'none';}
function lheCanEdit(){return ['admin','auditor','ppupd','opd','irban'].includes(String(currentUser?.role||''));}
function lheCanDelete(){return ['admin','auditor','ppupd','irban','opd'].includes(String(currentUser?.role||''));}
function lheField(id){return document.getElementById(id);}
function lheSetForm(item={}){
  lheUi.templateDueDateAuto=false;lheUi.templateDueDateValue='';
  lheUi.editingId=item.id||null;lheUi.selectedFollowupId=item.id||null;
  lheField('lheEditorTitle').textContent=item.id?'Ubah tindak lanjut':'Tambah tindak lanjut';
  lheRefreshYearLabels();
  const sourceYearValue=String(item.source_year||item.sourceYear||lheYearPair().current);
  const sourceYearSelect=lheField('lheSourceYear');
  if(sourceYearSelect&&!Array.from(sourceYearSelect.options).some(option=>option.value===sourceYearValue)){const option=document.createElement('option');option.value=sourceYearValue;option.textContent=`Tahun LHE ${sourceYearValue} (data tersimpan)`;option.dataset.legacyYear='true';sourceYearSelect.add(option);}
  if(sourceYearSelect)sourceYearSelect.value=sourceYearValue;
  if(lheField('lheTargetYear'))lheField('lheTargetYear').value=lheYearPair().current;
  lheField('lheRef').value=item.recommendation_ref||item.recommendationRef||'';
  lheField('lheRecommendation').value=item.recommendation||'';
  lheField('lheActionPlan').value=item.action_plan||item.actionPlan||'';
  lheField('lheIndicator').value=item.indicator||'';
  lheField('lheEvidenceRequired').value=item.evidence_required||item.evidenceRequired||'';
  lheField('lhePic').value=item.pic||'';
  lheField('lheDueDate').value=item.due_date||item.dueDate||'';
  lheField('lheActualAction').value=item.actual_action||item.actualAction||'';
  lheField('lheStatus').value=item.status||'Belum diverifikasi';
  const readOnly=!lheCanEdit();
  ['lheSourceYear','lheRef','lheRecommendation','lheActionPlan','lheIndicator','lheEvidenceRequired','lhePic','lheDueDate','lheActualAction','lheStatus'].forEach(id=>{lheField(id).disabled=readOnly;});
  lheField('lheSaveButton').style.display=readOnly?'none':'inline-flex';
  lheField('lheNewButton').style.display=readOnly?'none':'inline-flex';
  lheField('lheEvidenceChoose').style.display=currentUser?.role==='bpkp'?'none':'inline-flex';
  renderLheEvidenceList(item.evidence||[]);
  const baseline=lheField('lheTemplateBaseline');if(baseline)baseline.textContent='';
}
function renderLheEvidenceList(files=[]){
  const root=lheField('lheEvidenceList');if(!root)return;
  if(!lheUi.selectedFollowupId){root.innerHTML='<div class="sheet-link-card">Pilih atau simpan satu butir tindak lanjut terlebih dahulu untuk mengaitkan bukti.</div>';return;}
  const arr=Array.isArray(files)?files:[];
  if(!arr.length){root.innerHTML='<div class="sheet-link-card">Belum ada bukti dukung untuk butir ini.</div>';return;}
  root.innerHTML=arr.map(f=>{
    const workflow=f.uploadId?`<button type="button" class="evidence-workflow-btn" data-opd-id="${sheetLinksEsc(lheUi.opdId)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Bukti LHE')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-shield"/></svg> Alur Verifikasi</button>`:'';const preview=f.uploadId?`<button type="button" class="evidence-preview-btn" data-opd-id="${sheetLinksEsc(lheUi.opdId)}" data-upload-id="${sheetLinksEsc(f.uploadId)}" data-file-name="${sheetLinksEsc(f.fileName||'Bukti LHE')}" data-file-type="${sheetLinksEsc(f.fileType||'application/octet-stream')}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-eye"/></svg> Pratinjau</button>`:'';
    const retry=driveRetryButton(f,{type:'lhe',opdId:lheUi.opdId,followupId:lheUi.selectedFollowupId});
    const del=currentUser?.role==='bpkp'?'':`<button type="button" class="lhe-evidence-delete" data-upload-id="${sheetLinksEsc(f.uploadId)}">Hapus</button>`;
    return `<div class="rtp-file-item"><div><div class="rtp-file-name"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-clip"/></svg> ${sheetLinksEsc(f.fileName||'Bukti dukung')}</div><div class="rtp-file-meta">${sheetLinksEsc(f.syncStatus||'tersimpan')}${f.uploadedAt?' · '+sheetLinksEsc(f.uploadedAt):''}${f.syncError?' · '+sheetLinksEsc(f.syncError):''}</div></div><div class="rtp-file-actions">${preview}${workflow}${retry}${del}</div></div>`;
  }).join('');
}
function renderLheFollowupList(){
  const root=lheField('lheFollowupList');if(!root)return;
  const items=Array.isArray(lheUi.items)?lheUi.items:[];
  const row=rows.find(r=>String(r.id)===String(lheUi.opdId));if(row){row.lheFollowupCount=items.length;}
  if(!items.length){root.innerHTML='<div class="sheet-link-card">Belum ada butir tindak lanjut. Pilih template rekomendasi di sebelah kanan untuk memulai.</div>';render();return;}
  root.innerHTML=items.map(item=>{
    const evidence=Array.isArray(item.evidence)?item.evidence:[];
    const active=String(item.id)===String(lheUi.selectedFollowupId);
    const deleteBtn=lheCanDelete()?`<button type="button" class="lhe-delete-followup" data-id="${sheetLinksEsc(item.id)}"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-trash"/></svg> Hapus Butir</button>`:'';
    const openLabel=lheCanEdit()?'Buka / Edit':' Lihat';
    return `<article class="lhe-followup-card" style="${active?'border-color:#2563eb;background:#eff6ff;':''}">
      <h5>${sheetLinksEsc(item.recommendation_ref||'Tanpa Ref.')} · ${sheetLinksEsc(item.recommendation||'Rekomendasi belum diisi')}</h5>
      <div style="display:flex;gap:6px;flex-wrap:wrap;font-size:11px;"><span class="badge">Tahun TL ${sheetLinksEsc(item.year||currentYear)}</span><span class="badge">Tahun LHE ${sheetLinksEsc(item.source_year||'—')}</span><span class="badge">${sheetLinksEsc(item.status||'Belum diverifikasi')}</span><span class="badge">Bukti ${evidence.length}</span></div>
      <p><b>Rencana aksi:</b> ${sheetLinksEsc(item.action_plan||'Belum diisi')}</p>
      <p><b>Indikator:</b> ${sheetLinksEsc(item.indicator||'Belum diisi')}</p>
      <p><b>Bukti dukung yang diperlukan:</b> ${sheetLinksEsc(item.evidence_required||'Belum ditentukan')}</p>
      <p><b>PIC / tenggat:</b> ${sheetLinksEsc(item.pic||'Belum diisi')} · ${sheetLinksEsc(item.due_date||'Belum ditentukan')}</p>
      <p><b>Realisasi aktual:</b> ${sheetLinksEsc(item.actual_action||'Belum diisi')}</p>
      <p><b>Status verifikasi evidence:</b> ${sheetLinksEsc(item.verification_status||'Belum diverifikasi')}</p>
      <div class="lhe-followup-actions"><button type="button" class="lhe-edit-followup" data-id="${sheetLinksEsc(item.id)}">${openLabel}</button>${deleteBtn}</div>
    </article>`;
  }).join('');
  render();
}
async function loadLheFollowups(){
  if(!lheUi.opdId)return;
  lheStatus('Memuat tindak lanjut…');
  try{
    const data=await callServer('getLheFollowups',{opdId:lheUi.opdId,year:currentYear});
    lheUi.items=Array.isArray(data.items)?data.items:[];
    renderLheFollowupList();
    const selected=lheUi.items.find(x=>String(x.id)===String(lheUi.selectedFollowupId));
    if(selected)renderLheEvidenceList(selected.evidence||[]);else renderLheEvidenceList([]);
    lheStatus(`${lheUi.items.length} butir tindak lanjut tersedia untuk tahun aplikasi ${currentYear}.`,'success');
  }catch(err){lheStatus('Gagal memuat tindak lanjut: '+err.message,'error');}
}
async function loadLheTemplates(){
  if(!lheUi.templateLoaded){
    const response=await fetch(`/lhe-followup-templates.json?v=20261015-lhe-neutral-templates-v1&_=${Date.now()}`,{cache:'no-store'});
    if(!response.ok)throw new Error('File template rekomendasi tidak dapat dimuat.');
    const payload=await response.json();lheUi.templates=Array.isArray(payload.templates)?payload.templates:[];lheUi.templateLoaded=true;
  }
  const years=lheYearPair();
  const select=lheField('lheTemplateSelect');
  if(select){
    const prior=select.value;
    select.innerHTML=`<option value="">Pilih templat rekomendasi untuk Tahun Anggaran ${sheetLinksEsc(years.current)}…</option>`+lheUi.templates.map((t,i)=>`<option value="${i}">${sheetLinksEsc(t.category||'Rekomendasi umum')} · Ref. ${sheetLinksEsc(t.recommendationRef||'—')} — ${sheetLinksEsc(String(t.recommendation||'').slice(0,150))}</option>`).join('');
    if(prior!==''&&lheUi.templates[Number(prior)])select.value=prior;
  }
  const sourceSelect=lheField('lheSourceYear');
  if(sourceSelect){
    const current=String(sourceSelect.value||years.current);
    const currentNumber=Number(years.current)||new Date().getFullYear();
    const earliestYear=Math.max(2000,currentNumber-20);
    const yearOptions=[];
    for(let year=currentNumber+2;year>=earliestYear;year--){
      const value=String(year);
      const label=value===years.current?`Tahun berjalan — ${value}`:value===years.previous?`Tahun sebelumnya — ${value}`:`Tahun LHE ${value}`;
      yearOptions.push(`<option value="${value}">${sheetLinksEsc(label)}</option>`);
    }
    sourceSelect.innerHTML=yearOptions.join('');
    sourceSelect.value=yearOptions.some(option=>option.includes(`value="${current}"`))?current:years.current;
  }
  const notice=lheField('lheFollowupNotice');
  if(notice)notice.textContent=`Pilih rekomendasi yang paling sesuai dengan LHE yang sedang ditindaklanjuti. Tahun tindak lanjut otomatis mengikuti Tahun Anggaran aktif ${years.current}. Templat hanya acuan: sesuaikan rumusan, PIC, indikator dan tenggat; realisasi, status serta bukti aktual harus diisi dan diverifikasi terpisah.`;
  lheRefreshYearLabels();
}
async function openLheFollowupModal(id){
  const row=rows.find(r=>String(r.id)===String(id));if(!row)return;
  lheUi.opdId=String(id);lheUi.items=[];lheUi.selectedFollowupId=null;lheUi.editingId=null;
  lheField('lheFollowupOpdName').textContent=`${row.opd||'Tanpa Nama'} · Tahun ${lheYearPair().current}`;
  lheRefreshYearLabels();
  lheField('lheFollowupModal').classList.add('active');if(lheField('lheTemplateSelect'))lheField('lheTemplateSelect').value='';lheSetForm({});
  try{await loadLheTemplates();}catch(err){lheStatus('Templat gagal dimuat: '+err.message,'error');}
  await loadLheFollowups();
}
function chooseLheTemplate(){
  const idx=lheField('lheTemplateSelect').value;if(idx==='')return;
  const t=lheUi.templates[Number(idx)];if(!t)return;
  lheUi.editingId=null;lheUi.selectedFollowupId=null;
  const targetYear=lheYearPair().current;
  const suggestedDueDate=lheMapDueDateToTargetYear(t.dueDate,targetYear,targetYear);
  lheSetForm({sourceYear:targetYear,recommendationRef:t.recommendationRef,recommendation:t.recommendation,actionPlan:t.actionPlan,indicator:t.indicator,evidenceRequired:t.evidenceRequired,pic:t.pic,dueDate:suggestedDueDate,status:'Belum diverifikasi'});
  lheUi.templateDueDateAuto=true;lheUi.templateDueDateValue=suggestedDueDate;
  lheField('lheActualAction').value='';
  let baseline=lheField('lheTemplateBaseline');
  if(!baseline){baseline=document.createElement('div');baseline.id='lheTemplateBaseline';baseline.className='sheet-links-info';lheField('lheTemplateSelect').insertAdjacentElement('afterend',baseline);}
  baseline.textContent=`Templat ini hanya acuan. Status dan realisasi tidak disalin sebagai kondisi aktual. Periksa dan sesuaikan dengan LHE serta keadaan terbaru. Bukti dukung yang disarankan: ${t.evidenceRequired||'tentukan sesuai rekomendasi'}.`;
  renderLheEvidenceList([]);lheStatus(`Templat rekomendasi dimuat untuk Tahun Anggaran ${targetYear}; status dan realisasi tetap perlu diperiksa.`,'success');
}
async function saveLheFollowup(){
  if(!lheCanEdit()){lheStatus('Role akun ini hanya dapat membaca tindak lanjut.','error');return;}
  const payload={opdId:lheUi.opdId,year:currentYear,id:lheUi.editingId||'',sourceYear:lheField('lheSourceYear').value,recommendationRef:lheField('lheRef').value.trim(),recommendation:lheField('lheRecommendation').value.trim(),actionPlan:lheField('lheActionPlan').value.trim(),indicator:lheField('lheIndicator').value.trim(),evidenceRequired:lheField('lheEvidenceRequired').value.trim(),pic:lheField('lhePic').value.trim(),dueDate:lheField('lheDueDate').value.trim(),actualAction:lheField('lheActualAction').value.trim(),status:lheField('lheStatus').value};
  try{
    lheField('lheSaveButton').disabled=true;lheStatus('Menyimpan butir tindak lanjut…');
    const result=await callServer('saveLheFollowup',payload);lheUi.selectedFollowupId=result.id;lheUi.editingId=result.id;
    await loadLheFollowups();lheSetForm(lheUi.items.find(x=>String(x.id)===String(result.id))||{id:result.id,...payload});
    lheStatus(`Tindak lanjut tersimpan untuk Tahun Anggaran ${currentYear}. Status tetap perlu verifikasi sesuai proses.`,'success');
  }catch(err){lheStatus('Gagal menyimpan: '+err.message,'error');}
  finally{lheField('lheSaveButton').disabled=false;}
}
async function exportLheFollowupsExcel(){
  if(!Array.isArray(lheUi.items)||!lheUi.items.length){lheStatus('Belum ada butir tersimpan untuk diekspor.','error');return;}
  try{await ensureExportLibrary('XLSX');}catch(err){lheStatus('Fitur Excel tidak dapat dimuat: '+err.message,'error');return;}
  const row=rows.find(r=>String(r.id)===String(lheUi.opdId));
  const year=String(currentYear||new Date().getFullYear());
  const aoa=[
    ['RENCANA AKSI TINDAK LANJUT SPIP TERINTEGRASI'],
    [`OPD: ${row?.opd||'—'} | Tahun Anggaran Tindak Lanjut: ${year}`],
    ['Rencana aksi, PIC dan waktu merupakan usulan. Realisasi/status harus menggambarkan kondisi aktual; tautan bukti hanya diisi bila tersedia.'],
    ['No.','Ref. rekomendasi','Penanggung jawab / pendukung (usulan)','Rekomendasi laporan (ringkasan)','Rencana aksi / upaya perbaikan yang diusulkan','Target / indikator penyelesaian','Bukti tindak lanjut yang diperlukan','Waktu penyelesaian (usulan)','Realisasi upaya perbaikan','Status terkini','Link bukti tindak lanjut','Catatan verifikasi APIP','Tahun LHE']
  ];
  lheUi.items.forEach((item,i)=>{
    const evidence=Array.isArray(item.evidence)?item.evidence:[];
    const links=evidence.map(f=>f.webViewLink||f.driveUrl||f.publicUrl||'').filter(Boolean).join('\n');
    aoa.push([i+1,item.recommendation_ref||'',item.pic||'',item.recommendation||'',item.action_plan||'',item.indicator||'',item.evidence_required||'',item.due_date||'',item.actual_action||'',item.status||'Belum diverifikasi',links,item.verifier_note||'',item.source_year||'']);
  });
  const wb=XLSX.utils.book_new(),ws=XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges']=[{s:{r:0,c:0},e:{r:0,c:12}},{s:{r:1,c:0},e:{r:1,c:12}},{s:{r:2,c:0},e:{r:2,c:12}}];
  ws['!freeze']={xSplit:0,ySplit:4};ws['!autofilter']={ref:`A4:M${aoa.length}`};
  ws['!cols']=[{wch:6},{wch:18},{wch:32},{wch:48},{wch:58},{wch:42},{wch:46},{wch:25},{wch:48},{wch:23},{wch:42},{wch:42},{wch:12}];
  for(let r=0;r<aoa.length;r++)for(let c=0;c<13;c++){const cell=ws[XLSX.utils.encode_cell({r,c})];if(cell)cell.s={alignment:{vertical:'top',wrapText:true}};}
  XLSX.utils.book_append_sheet(wb,ws,'Rencana Aksi');
  const safe=String(row?.opd||'OPD').replace(/[\\/:*?"<>|]/g,' ').trim().slice(0,65)||'OPD';
  XLSX.writeFile(wb,`${safe}-${year}-Tindak-Lanjut-LHE-SPIP.xlsx`);
  lheStatus('Ekspor Excel berhasil. Format mengikuti kolom rencana aksi pada contoh workbook, dengan realisasi/status tetap berasal dari data tersimpan.','success');
}
async function uploadLheEvidence(){
  const row=rows.find(r=>String(r.id)===String(lheUi.opdId));const file=lheField('lheEvidenceInput').files?.[0];
  if(!row||!file)return;
  if(!lheUi.selectedFollowupId){lheStatus('Pilih atau simpan butir tindak lanjut sebelum mengunggah bukti.','error');lheField('lheEvidenceInput').value='';return;}
  if(file.size>MAX_FILE_UPLOAD_BYTES){lheStatus('File lebih dari 10 MB. Pilih file yang lebih kecil.','error');lheField('lheEvidenceInput').value='';return;}
  try{
    lheStatus('Mengunggah bukti dukung…');
    const uploadId=crypto.randomUUID();
    const pendingRecord={type:'lhe_evidence',uploadId,opdId:row.id,year:currentYear,followupId:lheUi.selectedFollowupId,file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};
    pendingUploadFiles.set(uploadId,file);await persistUploadBeforeSend(pendingRecord);
    const result=await callServerWithRetry('uploadLheEvidence',{__binaryFile:file,opdId:row.id,year:currentYear,followupId:lheUi.selectedFollowupId,fileName:file.name,fileType:file.type||'application/octet-stream',uploadId},3);
    if(result.r2Saved&&result.r2Key){pendingUploadFiles.delete(uploadId);await deletePendingUploadFromIndexedDB(uploadId);}else{pendingRecord.r2Key=null;pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);}
    await loadLheFollowups();lheStatus(result.syncStatus==='done'?'Bukti tersimpan di R2 dan Google Drive.':'Bukti aman tersimpan di R2; Google Drive belum berhasil dan akan dicoba otomatis.','success');
  }catch(err){lheStatus('Upload bukti tidak selesai: '+err.message,'error');}
  finally{lheField('lheEvidenceInput').value='';}
}
async function deleteLheAttachment(uploadId){
  if(!confirm('Hapus file bukti dukung ini dari R2 dan Google Drive?'))return;
  try{lheStatus('Menghapus bukti…');const result=await callServer('deleteLheEvidence',{opdId:lheUi.opdId,year:currentYear,followupId:lheUi.selectedFollowupId,uploadId});await loadLheFollowups();lheStatus(result?.cleanupWarnings?.length?'Bukti dihapus dari daftar, tetapi ada file cadangan yang gagal dibersihkan. Hubungi admin untuk pemeriksaan.':'Bukti dukung dihapus.','success');}catch(err){lheStatus('Gagal menghapus bukti: '+err.message,'error');}
}
function closeLheFollowupModal(){lheField('lheFollowupModal')?.classList.remove('active');lheUi.opdId=null;}
lheField('lheTemplateSelect')?.addEventListener('change',chooseLheTemplate);
lheField('lheExportExcel')?.addEventListener('click',exportLheFollowupsExcel);
lheField('lheDueDate')?.addEventListener('input',()=>{lheUi.templateDueDateAuto=false;});
lheField('lheSaveButton')?.addEventListener('click',saveLheFollowup);
lheField('lheNewButton')?.addEventListener('click',()=>{lheField('lheTemplateSelect').value='';lheField('lheTemplateBaseline')?.remove();lheSetForm({});lheStatus('Form baru siap diisi.','');});
lheField('lheEvidenceChoose')?.addEventListener('click',()=>lheField('lheEvidenceInput')?.click());
lheField('lheEvidenceInput')?.addEventListener('change',uploadLheEvidence);
lheField('lheFollowupRefresh')?.addEventListener('click',loadLheFollowups);
lheField('lheFollowupClose')?.addEventListener('click',closeLheFollowupModal);lheField('lheFollowupCloseFooter')?.addEventListener('click',closeLheFollowupModal);
lheField('lheFollowupList')?.addEventListener('click',async e=>{
  const edit=e.target.closest('.lhe-edit-followup');if(edit){const item=lheUi.items.find(x=>String(x.id)===String(edit.dataset.id));if(item){lheField('lheTemplateSelect').value='';lheField('lheTemplateBaseline')?.remove();lheSetForm(item);renderLheEvidenceList(item.evidence||[]);lheStatus(`Sedang mengedit ${item.recommendation_ref||'butir'}; simpan setelah diperiksa.`);}return;}
  const del=e.target.closest('.lhe-delete-followup');if(del){
    if(!lheCanDelete())return;
    const targetId=String(del.dataset.id||'');
    const target=lheUi.items.find(x=>String(x.id)===targetId);
    const label=target?.recommendation_ref||target?.recommendation||'butir ini';
    if(!confirm(`Hapus ${label} beserta seluruh bukti yang terlampir? Tindakan ini tidak dapat dibatalkan.`))return;
    try{
      lheStatus('Menghapus butir…');
      const result=await callServer('deleteLheFollowup',{opdId:lheUi.opdId,year:currentYear,id:targetId});
      if(String(lheUi.selectedFollowupId)===targetId){lheUi.selectedFollowupId=null;lheUi.editingId=null;lheSetForm({});}
      await loadLheFollowups();
      lheStatus(result?.cleanupWarnings?.length?`Butir ${label} dihapus, tetapi sebagian salinan bukti gagal dibersihkan. Minta admin memeriksa Google Drive/R2.`:`Butir ${label} berhasil dihapus.`,'success');
    }catch(err){lheStatus('Gagal menghapus: '+err.message,'error');}
  }
});
lheField('lheEvidenceList')?.addEventListener('click',async e=>{
  const b=e.target.closest('.lhe-evidence-delete');if(b)deleteLheAttachment(b.dataset.uploadId);
});

// Shared preview renderer is loaded separately; the dashboard only opens its lightweight page.
function openEvidencePreview(info){
  const params=new URLSearchParams({opdId:String(info.opdId||''),uploadId:String(info.uploadId||''),year:String(info.year||currentYear),scope:info.scope==='pemda'?'pemda':'opd',fileName:String(info.fileName||'Evidence'),fileType:String(info.fileType||'application/octet-stream')});
  // Synchronous opening during the click avoids asynchronous popup blocking.
  const tab=window.open('/evidence-preview.html#'+params.toString(),'_blank');
  if(tab){tab.opener=null;return;}
  // Preserve a working inline fallback when browser policy blocks new tabs.
  renderEvidencePreview({...info,year:info.year||currentYear});
}

// ====== ALUR VERIFIKASI: ASESOR PM OPD → AUDITOR / PPUPD → BPKP ======
const workflowUi={opdId:null,uploadId:null,fileName:'Evidence',data:null};
const workflowStageLabels={asesor:'Asesor PM OPD (pemeriksaan awal)',auditor:'Auditor / PPUPD (pengiriman)',bpkp:'BPKP (verifikator akhir)',irban:'Irban (riwayat alur lama)'};
function workflowDate(value){if(!value)return '—';try{return new Date(Number(value)).toLocaleString('id-ID');}catch{return '—';}}
function workflowStatusLabel(status){return ({menunggu:'Menunggu',dikirim:'Dikirim Auditor / PPUPD',diterima:'Diterima',diterima_catatan:'Diterima dengan Catatan',dikembalikan:'Dikembalikan'})[status]||status||'Menunggu';}
function workflowSetStatus(message,type=''){const el=document.getElementById('evidenceWorkflowStatus');if(!el)return;el.textContent=message||'';el.className='sheet-links-status'+(type?' '+type:'');el.style.display=message?'block':'none';}
function workflowCanSubmit(stage,data){
  const role=String(currentUser?.role||'');const roleStage=role==='ppupd'?'auditor':(role==='opd'?'asesor':role);if(role!=='admin'&&roleStage!==stage)return false;
  const stages=data?.stages||{};
  if(stage==='auditor'&&!['diterima','diterima_catatan'].includes(stages.asesor?.status))return false;
  if(stage==='bpkp'&&(stages.auditor?.status!=='dikirim'||!['diterima','diterima_catatan'].includes(stages.asesor?.status)))return false;
  return true;
}
function renderWorkflowStageCards(data){
  const root=document.getElementById('evidenceWorkflowStages');if(!root)return;
  root.innerHTML=['asesor','auditor','bpkp'].map(stage=>{
    const item=data?.stages?.[stage]||{status:'menunggu'};
    const good=['diterima','diterima_catatan','dikirim'].includes(item.status);
    const color=item.status==='dikembalikan'?'#b91c1c':good?'#166534':'#64748b';
    return `<div class="workflow-stage-card"><div><div class="workflow-stage-title">${workflowStageLabels[stage]}</div><div class="workflow-stage-status" style="color:${color};">${sheetLinksEsc(workflowStatusLabel(item.status))}</div></div><div><div style="font-size:12px;color:#475569;">Pemeriksa: ${sheetLinksEsc(item.examinerName||'—')} · ${sheetLinksEsc(workflowDate(item.updatedAt))}</div><p>${sheetLinksEsc(item.note||'Belum ada catatan.')}</p></div></div>`;
  }).join('');
  const history=document.getElementById('evidenceWorkflowHistory');const events=Array.isArray(data?.history)?data.history:[];
  history.innerHTML=events.length?events.map(item=>`<div class="sheet-link-card" style="margin:6px 0;"><b>${sheetLinksEsc(workflowStageLabels[item.stage]||item.stage)}</b> · ${sheetLinksEsc(workflowStatusLabel(item.status))}<div style="font-size:11px;color:#64748b;margin-top:4px;">${sheetLinksEsc(item.examiner_name||item.updated_by||'')} · ${sheetLinksEsc(workflowDate(item.created_at))}</div><div style="font-size:12px;margin-top:5px;white-space:pre-wrap;">${sheetLinksEsc(item.note||'')}</div></div>`).join(''):'<div class="sheet-link-card">Belum ada riwayat verifikasi.</div>';
  workflowUpdateForm();
}
function workflowUpdateForm(){
  const stageEl=document.getElementById('workflowStageSelect'),statusEl=document.getElementById('workflowStatusSelect'),save=document.getElementById('workflowSaveButton');if(!stageEl||!statusEl||!save)return;
  const role=String(currentUser?.role||'');if(role!=='admin'&&['opd','auditor','ppupd','bpkp'].includes(role))stageEl.value=role==='ppupd'?'auditor':(role==='opd'?'asesor':role);
  stageEl.disabled=role!=='admin';
  const stage=stageEl.value;const data=workflowUi.data||{};const statuses=stage==='auditor'?[['dikirim','Kirim ke BPKP']]:[['diterima','Diterima'],['diterima_catatan','Diterima dengan Catatan'],['dikembalikan','Dikembalikan / perlu perbaikan']];
  // Keep the operator's selected result when a note is typed or a status is
  // changed. Rebuilding the options without preserving it silently forces
  // 'Diterima', preventing 'Dikembalikan' and 'Diterima dengan Catatan'.
  const selectedStatus=statusEl.value;
  statusEl.innerHTML=statuses.map(([v,l])=>`<option value="${v}">${l}</option>`).join('');
  if(statuses.some(([v])=>v===selectedStatus))statusEl.value=selectedStatus;
  const can=workflowCanSubmit(stage,data);const ready=!['dikembalikan','diterima_catatan'].includes(statusEl.value)||document.getElementById('workflowNote').value.trim().length>=2;
  save.disabled=!can||!ready;save.title=!can?'Role belum sesuai atau tahap sebelumnya belum disetujui':'';
  const me=document.getElementById('workflowExaminer');if(me&&!me.value)me.value=currentUser?.displayName||currentUser?.username||'';
}
async function openEvidenceWorkflowModal(info){
  workflowUi.opdId=String(info.opdId||'');workflowUi.uploadId=String(info.uploadId||'');workflowUi.fileName=String(info.fileName||'Evidence');workflowUi.data=null;
  document.getElementById('evidenceWorkflowFileName').textContent=workflowUi.fileName;
  document.getElementById('workflowExaminer').value=currentUser?.displayName||currentUser?.username||'';document.getElementById('workflowNote').value='';
  const modal=document.getElementById('evidenceWorkflowModal');modal.classList.add('active');workflowSetStatus('Memuat alur verifikasi…');
  try{const data=await callServer('getEvidenceWorkflow',{opdId:workflowUi.opdId,uploadId:workflowUi.uploadId,year:currentYear});workflowUi.data=data;renderWorkflowStageCards(data);workflowSetStatus('Tahapan dan riwayat verifikasi dimuat.','success');}
  catch(err){workflowSetStatus('Gagal memuat alur verifikasi: '+err.message,'error');}
}
async function saveEvidenceWorkflowStep(){
  const stage=document.getElementById('workflowStageSelect').value,status=document.getElementById('workflowStatusSelect').value,note=document.getElementById('workflowNote').value.trim(),examinerName=document.getElementById('workflowExaminer').value.trim();
  if(['dikembalikan','diterima_catatan'].includes(status)&&note.length<2){workflowSetStatus('Catatan wajib diisi untuk Diterima dengan Catatan atau Dikembalikan.','error');return;}
  try{document.getElementById('workflowSaveButton').disabled=true;workflowSetStatus('Menyimpan tahap verifikasi…');await callServer('saveEvidenceWorkflowStep',{opdId:workflowUi.opdId,uploadId:workflowUi.uploadId,year:currentYear,stage,status,note,examinerName});await openEvidenceWorkflowModal(workflowUi);workflowSetStatus('Tahap verifikasi tersimpan dan dicatat pada audit trail.','success');}
  catch(err){workflowSetStatus('Verifikasi gagal: '+err.message,'error');}
  finally{workflowUpdateForm();}
}
document.getElementById('workflowStageSelect')?.addEventListener('change',workflowUpdateForm);
document.getElementById('workflowStatusSelect')?.addEventListener('change',workflowUpdateForm);
document.getElementById('workflowNote')?.addEventListener('input',workflowUpdateForm);
document.getElementById('workflowSaveButton')?.addEventListener('click',saveEvidenceWorkflowStep);
document.getElementById('evidenceWorkflowRefresh')?.addEventListener('click',()=>openEvidenceWorkflowModal(workflowUi));
function closeEvidenceWorkflowModal(){document.getElementById('evidenceWorkflowModal')?.classList.remove('active');}
document.getElementById('evidenceWorkflowClose')?.addEventListener('click',closeEvidenceWorkflowModal);document.getElementById('evidenceWorkflowCloseFooter')?.addEventListener('click',closeEvidenceWorkflowModal);


// ====== KERTAS KERJA PEMDA MAHAKAM ULU: SAMPLING + VERIFIKASI 3 TAHAP ======
const pemdaWorkflowUi={rows:[],permissions:{},selectedOpdId:'',loading:false,saving:false,search:''};
const pemdaStatusLabels={
  pm:{belum:'Belum PM',dalam_proses:'Dalam proses PM',selesai:'PM selesai',perlu_perbaikan:'Perlu perbaikan'},
  qa:{belum:'Belum QA',dalam_proses:'Dalam proses QA',diterima:'QA diterima',diterima_catatan:'Diterima dengan catatan',dikembalikan:'Dikembalikan'},
  bpkp:{belum:'Belum diverifikasi',dalam_proses:'Dalam proses BPKP',diterima:'Diterima BPKP',diterima_catatan:'Diterima dengan catatan',dikembalikan:'Dikembalikan BPKP'}
};
function pemdaText(value){return escapeHtml(String(value??''));}
function pemdaStageBadge(stage,status){const s=String(status||'belum');const label=pemdaStatusLabels[stage]?.[s]||s;const cls=['selesai','diterima'].includes(s)?'done':['diterima_catatan','dalam_proses'].includes(s)?'progress':['perlu_perbaikan','dikembalikan'].includes(s)?'returned':'pending';const icon=cls==='done'?'':cls==='progress'?'◷':cls==='returned'?'!':'○';return `<span class="pemda-status-badge ${cls}"><i>${icon}</i>${pemdaText(label)}</span>`;}
function pemdaDate(value){const n=Number(value||0);return n?new Date(n).toLocaleString('id-ID',{dateStyle:'medium',timeStyle:'short'}):'Belum ada catatan';}
function pemdaWorkflowSetStatus(message,type=''){const el=document.getElementById('pemdaWorkflowStatus');if(!el)return;el.textContent=message||'';el.className='sheet-links-status'+(type?' '+type:'');el.style.display=message?'block':'none';}
function pemdaWorkflowCanShowEditor(){return !!(pemdaWorkflowUi.permissions.canPm||pemdaWorkflowUi.permissions.canQa||pemdaWorkflowUi.permissions.canBpkp||currentUser?.role==='admin');}
function renderPemdaWorkflowSummary(){const box=document.getElementById('pemdaWorkflowSummary');if(!box)return;const a=pemdaWorkflowUi.rows||[];const selected=a.filter(r=>r.isSample).length;const pm=a.filter(r=>r.pm?.status==='selesai').length;const qa=a.filter(r=>['diterima','diterima_catatan'].includes(r.qa?.status)).length;const bpkp=a.filter(r=>r.isSample&&['diterima','diterima_catatan'].includes(r.bpkp?.status)).length;const stats=[['Total OPD',a.length,'data OPD pada tahun terpilih'],['OPD Sampel',selected,'ditetapkan Inspektorat'],['PM Internal Selesai',pm,'Verifikasi tahap 1'],['QA Selesai',qa,'Verifikasi tahap 2'],['BPKP Selesai',bpkp,'sampel tahap 3']];box.innerHTML=stats.map(x=>`<div class="pemda-summary-card"><span>${pemdaText(x[0])}</span><strong>${x[1]}</strong><small>${pemdaText(x[2])}</small></div>`).join('');}
function renderPemdaWorkflowTable(){
  const tbody=document.getElementById('pemdaWorkflowTableBody');if(!tbody)return;
  const rows=(pemdaWorkflowUi.rows||[]).filter(r=>String(r.opd||'').toLowerCase().includes(String(pemdaWorkflowUi.search||'').toLowerCase()));
  if(!rows.length){tbody.innerHTML=`<tr><td colspan="8" class="pemda-table-empty">${pemdaWorkflowUi.rows.length?'Tidak ada OPD yang cocok dengan pencarian.':'Belum ada data OPD untuk tahun ini.'}</td></tr>`;renderPemdaWorkflowSummary();return;}
  tbody.innerHTML=rows.map((r,i)=>{
    const draft=!!r.draftIsSample,reason=String(r.draftSampleReason??'');
    const sampleDisabled=!pemdaWorkflowUi.permissions.canChooseSample||pemdaWorkflowUi.saving;
    const samplingChanged=draft!==!!r.isSample||reason!==String(r.sampleReason||'');
    const sourceStatus=String(r.sourceAssessmentStatus||'Belum Mengisi');
    const completeness=`${r.hasWorkbook?'Workbook PM':'○ Workbook PM belum tertaut'} · ${Number(r.pmReportCount||0)} laporan · ${Number(r.evidenceCount||0)} evidence`;
    const selectedMark=r.isSample?'<span class="pemda-sample-pill yes">OPD sampel</span>':'<span class="pemda-sample-pill no">Bukan sampel</span>';
    const locked=r.bpkp?.status&&r.bpkp.status!=='belum';
    return `<tr data-pemda-opd="${pemdaText(r.opdId)}" class="${r.isSample?'is-sample':''}">
      <td class="pemda-num">${i+1}</td>
      <td><div class="pemda-opd-name">${pemdaText(r.opd)}</div><div class="pemda-opd-meta">Status pengisian: ${pemdaText(sourceStatus)}<br>${pemdaText(completeness)}</div>${selectedMark}</td>
      <td>${pemdaStageBadge('pm',r.pm?.status)}${r.pm?.updatedAt?`<small class="pemda-stage-meta">${pemdaText(r.pm.examiner||r.pm.updatedBy)} · ${pemdaText(pemdaDate(r.pm.updatedAt))}</small>`:''}</td>
      <td>${pemdaStageBadge('qa',r.qa?.status)}${r.qa?.updatedAt?`<small class="pemda-stage-meta">${pemdaText(r.qa.examiner||r.qa.updatedBy)} · ${pemdaText(pemdaDate(r.qa.updatedAt))}</small>`:''}</td>
      <td><label class="pemda-sample-toggle"><input type="checkbox" data-pemda-sample="${pemdaText(r.opdId)}" ${draft?'checked':''} ${sampleDisabled?'disabled':''} aria-label="Jadikan ${pemdaText(r.opd)} sampel"><span></span><b>${draft?'Ya':'Tidak'}</b></label>${locked?'<small class="pemda-stage-meta">BPKP sudah memproses</small>':''}</td>
      <td><div class="pemda-sample-reason-wrap"><textarea data-pemda-reason="${pemdaText(r.opdId)}" rows="2" maxlength="1000" placeholder="Dasar pemilihan sampel..." ${sampleDisabled?'disabled':''}>${pemdaText(reason)}</textarea>${samplingChanged&&pemdaWorkflowUi.permissions.canChooseSample?'<small class="pemda-changed-note">Belum tersimpan</small>':''}</div></td>
      <td>${r.isSample?pemdaStageBadge('bpkp',r.bpkp?.status):'<span class="pemda-status-badge not-applicable"><i>—</i>Tidak menjadi sampel</span>'}${r.isSample&&r.bpkp?.updatedAt?`<small class="pemda-stage-meta">${pemdaText(r.bpkp.examiner||r.bpkp.updatedBy)} · ${pemdaText(pemdaDate(r.bpkp.updatedAt))}</small>`:''}${r.isSample&&!r.readyForBpkp&&r.bpkp?.status==='belum'?'<small class="pemda-stage-meta">Menunggu PM dan QA selesai</small>':''}</td>
      <td><button type="button" class="pemda-row-detail" data-pemda-detail="${pemdaText(r.opdId)}">${pemdaWorkflowCanShowEditor()?' Detail / Verifikasi':' Riwayat'}</button></td>
    </tr>`;
  }).join('');
  renderPemdaWorkflowSummary();
}
async function loadPemdaWorkflow(showStatus=true){
  if(pemdaWorkflowUi.loading)return;const modal=document.getElementById('pemdaWorkflowModal');if(!modal)return;
  pemdaWorkflowUi.loading=true;const refresh=document.getElementById('pemdaWorkflowRefresh');if(refresh)refresh.disabled=true;
  if(showStatus)pemdaWorkflowSetStatus('Memuat kertas kerja Pemda dan status verifikasi dari database pusat...');
  try{
    const res=await callServer('getPemdaWorkflow',{year:currentYear});
    pemdaWorkflowUi.permissions=res.permissions||{};
    const previous=new Map((pemdaWorkflowUi.rows||[]).map(r=>[String(r.opdId),r]));
    pemdaWorkflowUi.rows=(Array.isArray(res.rows)?res.rows:[]).map(r=>{
      const p=previous.get(String(r.opdId));
      const hasUnsaved=p&&(p.draftIsSample!==p.isSample||p.draftSampleReason!==p.sampleReason);
      return {...r,draftIsSample:hasUnsaved?p.draftIsSample:!!r.isSample,draftSampleReason:hasUnsaved?p.draftSampleReason:String(r.sampleReason||'')};
    });
    const yr=document.getElementById('pemdaWorkflowYear');if(yr)yr.textContent=`Tahun ${currentYear}`;
    const saveBtn=document.getElementById('pemdaWorkflowSaveSampling');if(saveBtn){saveBtn.style.display=pemdaWorkflowUi.permissions.canChooseSample?'inline-flex':'none';saveBtn.disabled=pemdaWorkflowUi.saving;}
    const note=document.getElementById('pemdaWorkflowFooterNote');if(note)note.textContent=pemdaWorkflowUi.permissions.canChooseSample?'Pilih OPD sampel dan isi dasar pemilihannya, lalu simpan.':'Pemilihan sampel hanya untuk Irban/Super Admin; verifikasi tiap tahap mengikuti peran akun.';
    renderPemdaWorkflowTable();if(showStatus)pemdaWorkflowSetStatus('Data berhasil dimuat. Tahapan tiap OPD ditampilkan terpisah dan mengikuti hak akses akun.','success');
    if(pemdaWorkflowUi.selectedOpdId){const current=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(pemdaWorkflowUi.selectedOpdId));if(current)renderPemdaWorkflowEditor(current);else closePemdaWorkflowEditor();}
  }catch(err){pemdaWorkflowSetStatus('Gagal memuat Kertas Kerja Pemda: '+(err?.message||err),'error');}
  finally{pemdaWorkflowUi.loading=false;if(refresh)refresh.disabled=false;}
}
function pemdaSelectOptions(stage,current){const options=stage==='pm'?[['belum','Belum PM'],['dalam_proses','Dalam proses PM'],['selesai','PM selesai'],['perlu_perbaikan','Perlu perbaikan']]:[['belum',stage==='qa'?'Belum QA':'Belum diverifikasi'],['dalam_proses',stage==='qa'?'Dalam proses QA':'Dalam proses BPKP'],['diterima',stage==='qa'?'QA diterima':'Diterima'],['diterima_catatan','Diterima dengan catatan'],['dikembalikan',stage==='qa'?'Dikembalikan / perlu perbaikan':'Dikembalikan / perlu perbaikan']];return options.map(([v,l])=>`<option value="${v}" ${String(current||'belum')===v?'selected':''}>${pemdaText(l)}</option>`).join('');}
function renderPemdaWorkflowEditor(r){
  const editor=document.getElementById('pemdaWorkflowEditor'),forms=document.getElementById('pemdaWorkflowStageForms');if(!editor||!forms)return;
  pemdaWorkflowUi.selectedOpdId=String(r.opdId);editor.hidden=false;
  document.getElementById('pemdaWorkflowEditorTitle').textContent=`Detail Verifikasi — ${r.opd}`;
  document.getElementById('pemdaWorkflowEditorMeta').textContent=`Tahun ${currentYear} · Status PM pengisian saat ini: ${r.sourceAssessmentStatus} · Versi data ${r.version}`;
  const perms=pemdaWorkflowUi.permissions,sections=[];
  const makeForm=(stage,label,desc,canSave)=>{
    const d=r[stage]||{status:'belum',examiner:'',note:'',updatedAt:0};
    const prerequisite=stage==='qa'&&r.pm?.status!=='selesai'?'Verif 1 belum selesai. Asesor OPD harus menandai PM internal selesai.':stage==='bpkp'&&!r.isSample?'OPD belum dipilih sebagai sampel.':stage==='bpkp'&&!r.readyForBpkp?'Verif BPKP terkunci sampai PM internal selesai dan QA diterima.':'';
    return `<section class="pemda-stage-form ${canSave?'editable':'readonly'}"><div class="pemda-stage-form-head"><div><span class="pemda-stage-number">${stage==='pm'?'1':stage==='qa'?'2':'3'}</span><div><h5>${pemdaText(label)}</h5><p>${pemdaText(desc)}</p></div></div>${pemdaStageBadge(stage,d.status)}</div>
      ${prerequisite?`<div class="pemda-prerequisite"><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-lock"/></svg> ${pemdaText(prerequisite)}</div>`:''}
      <div class="pemda-stage-form-grid"><label>Hasil tahap<select data-pemda-stage-status="${stage}" ${canSave?'':'disabled'}>${pemdaSelectOptions(stage,d.status)}</select></label><label>Nama pemeriksa<input data-pemda-stage-examiner="${stage}" maxlength="100" value="${pemdaText(d.examiner||currentUser?.displayName||currentUser?.username||'')}" ${canSave?'':'readonly'}></label></div>
      <label class="pemda-stage-note-label">Catatan / alasan pengembalian<textarea data-pemda-stage-note="${stage}" maxlength="2000" rows="2" placeholder="Wajib diisi jika perlu perbaikan, dikembalikan, atau diterima dengan catatan" ${canSave?'':'readonly'}>${pemdaText(d.note||'')}</textarea></label>
      <div class="pemda-stage-form-footer"><small>${d.updatedAt?`Terakhir diubah ${pemdaText(pemdaDate(d.updatedAt))} · ${pemdaText(d.updatedBy||d.examiner||'')}`:'Belum ada catatan tahap ini.'}</small>${canSave?`<button type="button" data-pemda-stage-save="${stage}" class="primary" ${stage==='qa'&&r.pm?.status!=='selesai'||stage==='bpkp'&&!r.readyForBpkp?'disabled':''}><svg class="ui-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><use href="#ki-save"/></svg> Simpan Verif ${stage==='pm'?'1':stage==='qa'?'2':'3'}</button>`:''}</div>
    </section>`;
  };
  if(perms.canPm)sections.push(makeForm('pm','PM Internal oleh Asesor OPD','Verif 1: periksa dokumen yang diunggah anggota dan kelengkapan pengisian kertas kerja.',true));
  else sections.push(makeForm('pm','PM Internal oleh Asesor OPD','Verif 1: periksa dokumen yang diunggah anggota dan kelengkapan pengisian kertas kerja.',false));
  if(perms.canQa)sections.push(makeForm('qa','Quality Assurance oleh Auditor / PPUPD','Verif 2: aktif setelah PM internal selesai. Catatan pengembalian wajib jelas.',true));
  else sections.push(makeForm('qa','Quality Assurance oleh Auditor / PPUPD','Verif 2: aktif setelah PM internal selesai. Catatan pengembalian wajib jelas.',false));
  if(perms.canBpkp)sections.push(makeForm('bpkp','Verifikasi BPKP atas PM Pemda','Verif 3: hanya aktif bagi OPD yang dipilih sebagai sampel dan sudah lolos QA.',true));
  else sections.push(makeForm('bpkp','Verifikasi BPKP atas PM Pemda','Verif 3: hanya aktif bagi OPD yang dipilih sebagai sampel dan sudah lolos QA.',false));
  forms.innerHTML=sections.join('');
  const audit=document.getElementById('pemdaWorkflowAudit');if(audit)audit.innerHTML='<p>Memuat riwayat audit...</p>';
  callServer('getPemdaWorkflowAudit',{opdId:r.opdId,year:currentYear}).then(res=>{
    if(String(pemdaWorkflowUi.selectedOpdId)!==String(r.opdId))return;
    const list=Array.isArray(res.entries)?res.entries:[];
    audit.innerHTML=list.length?list.map(e=>`<div class="pemda-audit-row"><span class="pemda-audit-dot"></span><div><b>${pemdaText(({sampling:'Perubahan sampling',pm:'PM internal / Verif 1',qa:'QA Auditor/PPUPD / Verif 2',bpkp:'Verifikasi BPKP / Verif 3','qa-reset':'Reset QA','bpkp-reset':'Reset verifikasi BPKP'})[e.action]||e.action)}</b><small>${pemdaText(e.updatedBy||'Pengguna')} · ${pemdaText(String(e.role||'').toUpperCase())} · ${pemdaText(pemdaDate(e.createdAt))}</small>${e.oldValue||e.newValue?`<p>${pemdaText(e.oldValue)} → ${pemdaText(e.newValue)}</p>`:''}${e.note?`<p>${pemdaText(e.note)}</p>`:''}</div></div>`).join(''):'<p>Belum ada riwayat perubahan.</p>';
  }).catch(err=>{audit.innerHTML=`<p>Riwayat belum dapat dimuat: ${pemdaText(err.message||err)}</p>`;});
}
function closePemdaWorkflowEditor(){pemdaWorkflowUi.selectedOpdId='';const editor=document.getElementById('pemdaWorkflowEditor');if(editor)editor.hidden=true;}
async function savePemdaWorkflowStage(stage,button){
  const row=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(pemdaWorkflowUi.selectedOpdId));if(!row)return;
  const status=document.querySelector(`[data-pemda-stage-status="${stage}"]`)?.value||'';
  const examinerName=document.querySelector(`[data-pemda-stage-examiner="${stage}"]`)?.value.trim()||'';
  const note=document.querySelector(`[data-pemda-stage-note="${stage}"]`)?.value.trim()||'';
  if(!examinerName){pemdaWorkflowSetStatus('Nama pemeriksa wajib diisi.','error');return;}
  if(['perlu_perbaikan','diterima_catatan','dikembalikan'].includes(status)&&note.length<2){pemdaWorkflowSetStatus('Catatan wajib diisi untuk status ini.','error');return;}
  if(button)button.disabled=true;pemdaWorkflowSetStatus(`Menyimpan Verifikasi ${stage.toUpperCase()}...`);
  try{await callServerWithRetry('savePemdaVerification',{opdId:row.opdId,year:currentYear,stage,status,examinerName,note,version:row.version},1);pemdaWorkflowSetStatus('Tahap verifikasi tersimpan. Riwayat audit sudah dicatat.','success');await loadPemdaWorkflow(false);}
  catch(err){pemdaWorkflowSetStatus('Verifikasi gagal disimpan: '+(err.message||err),'error');}
  finally{if(button)button.disabled=false;}
}
async function savePemdaSamplingChanges(){
  if(pemdaWorkflowUi.saving)return;const changed=pemdaWorkflowUi.rows.filter(r=>!!r.draftIsSample!==!!r.isSample||String(r.draftSampleReason??'')!==String(r.sampleReason||''));
  if(!changed.length){pemdaWorkflowSetStatus('Tidak ada perubahan pilihan sampling untuk disimpan.','success');return;}
  for(const r of changed){if(r.draftIsSample&&String(r.draftSampleReason||'').trim().length<3){pemdaWorkflowSetStatus(`Dasar/catatan sampling untuk “${r.opd}” wajib diisi minimal 3 karakter.`,'error');return;}}
  pemdaWorkflowUi.saving=true;const btn=document.getElementById('pemdaWorkflowSaveSampling');if(btn){btn.disabled=true;btn.textContent='Menyimpan...';}
  const results=[];let index=0;
  try{
    // Small concurrency window keeps a batch of OPD selections responsive under D1 load.
    const workers=Array.from({length:Math.min(4,changed.length)},async()=>{while(index<changed.length){const r=changed[index++];try{const result=await callServerWithRetry('savePemdaSampling',{opdId:r.opdId,year:currentYear,isSample:!!r.draftIsSample,sampleReason:String(r.draftSampleReason||'').trim(),version:r.version},2);results.push({ok:true,opd:r.opd,result});}catch(err){results.push({ok:false,opd:r.opd,error:err.message||String(err)});}}});
    await Promise.all(workers);
    const ok=results.filter(x=>x.ok).length,failed=results.filter(x=>!x.ok);
    if(failed.length){pemdaWorkflowSetStatus(`${ok} perubahan tersimpan, ${failed.length} gagal. ${failed.slice(0,3).map(x=>x.opd+': '+x.error).join(' | ')} Data dimuat ulang agar status server tetap menjadi sumber utama.`,'error');await loadPemdaWorkflow(false);}
    else{pemdaWorkflowSetStatus(`${ok} perubahan sampling berhasil disimpan beserta catatan audit.`,'success');await loadPemdaWorkflow(false);}
  }finally{pemdaWorkflowUi.saving=false;if(btn){btn.disabled=false;setUiLabel(btn,'save','Simpan Pilihan Sampling');}renderPemdaWorkflowTable();}
}
function openPemdaWorkflow(){const modal=document.getElementById('pemdaWorkflowModal');if(!modal)return;if(!currentUser){alert('Silakan login terlebih dahulu.');return;}modal.classList.add('active');pemdaWorkflowUi.search='';const search=document.getElementById('pemdaWorkflowSearch');if(search)search.value='';closePemdaWorkflowEditor();loadPemdaWorkflow(true);}
function closePemdaWorkflow(){document.getElementById('pemdaWorkflowModal')?.classList.remove('active');closePemdaWorkflowEditor();}
document.getElementById('btnPemdaWorkflow')?.addEventListener('click',openPemdaWorkflow);
document.getElementById('pemdaWorkflowClose')?.addEventListener('click',closePemdaWorkflow);
document.getElementById('pemdaWorkflowCloseFooter')?.addEventListener('click',closePemdaWorkflow);
document.getElementById('pemdaWorkflowRefresh')?.addEventListener('click',()=>loadPemdaWorkflow(true));
document.getElementById('pemdaWorkflowSaveSampling')?.addEventListener('click',savePemdaSamplingChanges);
document.getElementById('pemdaWorkflowEditorClose')?.addEventListener('click',closePemdaWorkflowEditor);
document.getElementById('pemdaWorkflowSearch')?.addEventListener('input',e=>{pemdaWorkflowUi.search=e.target.value||'';renderPemdaWorkflowTable();});
document.getElementById('pemdaWorkflowTableBody')?.addEventListener('change',e=>{
  const sample=e.target.closest('[data-pemda-sample]');if(sample){const row=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(sample.dataset.pemdaSample));if(row){row.draftIsSample=sample.checked;renderPemdaWorkflowTable();}return;}
  const reason=e.target.closest('[data-pemda-reason]');if(reason){const row=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(reason.dataset.pemdaReason));if(row){row.draftSampleReason=reason.value;renderPemdaWorkflowTable();}}
});
document.getElementById('pemdaWorkflowTableBody')?.addEventListener('input',e=>{
  const reason=e.target.closest('[data-pemda-reason]');if(reason){const row=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(reason.dataset.pemdaReason));if(row)row.draftSampleReason=reason.value;}
});
document.getElementById('pemdaWorkflowTableBody')?.addEventListener('click',e=>{const btn=e.target.closest('[data-pemda-detail]');if(!btn)return;const row=pemdaWorkflowUi.rows.find(r=>String(r.opdId)===String(btn.dataset.pemdaDetail));if(row)renderPemdaWorkflowEditor(row);});
document.getElementById('pemdaWorkflowStageForms')?.addEventListener('click',e=>{const btn=e.target.closest('[data-pemda-stage-save]');if(btn)savePemdaWorkflowStage(btn.dataset.pemdaStageSave,btn);});
document.addEventListener('click',event=>{if(event.target===document.getElementById('pemdaWorkflowModal'))closePemdaWorkflow();});

// ====== DASHBOARD KK PM SPIP KHUSUS PEMDA (terpisah dari setiap workbook OPD) ======
const pemdaPmDash={loading:false,creating:false,workflow:[],workbook:null,sheets:[],masterSheets:[],manifest:[],permissions:{canManage:false},templateConfig:null,evidenceFiles:[],evidenceSummary:{total:0,verified:0,returned:0,byTarget:{}},evidenceError:'',evidenceHistoryTarget:'T2',evidenceHistoryParamKey:'',evidenceHistoryLevelKey:'',lastLoadedAt:0};
let pemdaPmManifestPromise=null;
function pemdaPmDashStatus(message,state=''){const el=document.getElementById('pemdaPmDashboardStatus');if(!el)return;el.textContent=message;el.className='sheet-links-status'+(state?' '+state:'');}
function pemdaPmScore(value){return value===null||value===undefined||value===''||!Number.isFinite(Number(value))?'—':Number(value).toLocaleString('id-ID',{minimumFractionDigits:2,maximumFractionDigits:2});}
function pemdaPmScoreCell(value){return value===null||value===undefined||value===''||!Number.isFinite(Number(value))?'<span class="pemda-pm-score-empty">—</span>':`<b>${escapeHtml(pemdaPmScore(value))}</b>`;}
function pemdaPmStatusLabel(stage,status){const map={belum:'Belum',dalam_proses:stage==='pm'?'Dalam proses PM':stage==='qa'?'Dalam proses QA':'Dalam proses BPKP',selesai:'Selesai',diterima:'Diterima',diterima_catatan:'Diterima + catatan',perlu_perbaikan:'Perlu perbaikan',dikembalikan:'Dikembalikan'};return map[String(status||'belum')]||String(status||'Belum');}
function pemdaPmStageClass(status){return ['selesai','diterima','diterima_catatan'].includes(String(status||''))?'done':['dalam_proses'].includes(String(status||''))?'progress':['perlu_perbaikan','dikembalikan'].includes(String(status||''))?'warning':'pending';}
function liveSheetCountFromState(){const s=pemdaPmDash?.sheets;return Array.isArray(s)&&s.length?s.length:(Array.isArray(pemdaPmDash?.manifest)?pemdaPmDash.manifest.length:0);}
function renderPemdaPmDashboard(){
  const rows=Array.isArray(pemdaPmDash.workflow)?pemdaPmDash.workflow:[];const samples=rows.filter(r=>r.isSample);const wb=pemdaPmDash.workbook||{};const canManage=!!pemdaPmDash.permissions.canManage;
  const templatePanel=document.getElementById('pemdaPmTemplateAdminPanel');if(templatePanel)templatePanel.hidden=!['admin','irban'].includes(pemdaPmRole());
  const evidencePanel=document.getElementById('pemdaPmEvidencePanel');if(evidencePanel)evidencePanel.hidden=!['admin','irban','auditor','ppupd','bpkp'].includes(pemdaPmRole());
  const pmDone=samples.filter(r=>r.pm?.status==='selesai').length;const qaDone=samples.filter(r=>['diterima','diterima_catatan'].includes(r.qa?.status)).length;const bpkpDone=samples.filter(r=>['diterima','diterima_catatan'].includes(r.bpkp?.status)).length;
  const stats=[['OPD dalam cakupan',rows.length,'Data OPD yang dapat diakses akun'],['OPD Sampling Terpilih',samples.length,'Sumber: pilihan sampling tersimpan'],['PM Internal Selesai',pmDone,'Tahap 1 untuk OPD sampling'],['QA Diterima',qaDone,'Tahap 2 untuk OPD sampling'],['BPKP Selesai',bpkpDone,'Tahap 3 untuk OPD sampling']];
  const summary=document.getElementById('pemdaPmDashboardSummary');if(summary)summary.innerHTML=stats.map(x=>`<div class="pemda-pm-stat-card"><span>${escapeHtml(x[0])}</span><strong>${x[1].toLocaleString('id-ID')}</strong><small>${escapeHtml(x[2])}</small></div>`).join('');
  const name=document.getElementById('pemdaPmWorkbookName'),meta=document.getElementById('pemdaPmWorkbookMeta'),notice=document.getElementById('pemdaPmWorkbookNotice');
  const createBtn=document.getElementById('pemdaPmWorkbookCreate'),syncBtn=document.getElementById('pemdaPmWorkbookSync'),openBtn=document.getElementById('pemdaPmWorkbookOpen');
  const exists=!!(wb.workbookSpreadsheetId||wb.workbookUrl);if(name)name.textContent=exists?(wb.workbookName||`PEMERINTAH KABUPATEN MAHAKAM ULU - KK PM SPIP - ${currentYear}`):'KK PM SPIP Pemda belum dibuat';
  if(meta)meta.textContent=exists?`Tahun ${currentYear} · Terakhir disimpan ${pemdaDate(wb.updatedAt||0)}${wb.updatedBy?` oleh ${wb.updatedBy}`:''} · workbook Pemda tersendiri`:`Tahun ${currentYear} · Master template tersedia melalui konfigurasi Google Sheets PM pada server.`;
  if(notice){notice.className='pemda-pm-workbook-notice'+(pemdaPmDash.workbook?.needsSync?' warning':'');notice.textContent=exists?(pemdaPmDash.workbook.needsSync?`Workbook saat ini perlu diverifikasi/disinkronkan: ${pemdaPmDash.workbook.needsSyncReason||'revisi master berubah'}. File lama tidak akan dihapus.`:`Workbook aktif tersambung dan telah tervalidasi sebagai master PM_2026 (${Array.isArray(wb.sheets)?wb.sheets.length:liveSheetCountFromState()} sheet). Isian dilakukan pada Google Spreadsheet khusus Pemda; semua tab master dipertahankan dan data workbook OPD tetap terpisah.`):'Belum ada salinan workbook Pemda pada database. Klik “Buat dari Master” untuk membuat workbook mandiri dari template resmi.';}
  if(createBtn){createBtn.hidden=exists||!canManage;createBtn.disabled=pemdaPmDash.creating;createBtn.textContent=pemdaPmDash.creating?'Membuat...':'Buat dari Master';}
  if(syncBtn){syncBtn.hidden=!exists||!pemdaPmDash.workbook?.needsSync||!canManage;syncBtn.disabled=pemdaPmDash.creating;}
  if(openBtn){openBtn.hidden=!exists||!!pemdaPmDash.workbook?.needsSync;openBtn.disabled=pemdaPmDash.creating;}
  const liveSheets=Array.isArray(pemdaPmDash.sheets)?pemdaPmDash.sheets:[];const fallback=Array.isArray(pemdaPmDash.manifest)?pemdaPmDash.manifest:[];const masterSheets=Array.isArray(pemdaPmDash.masterSheets)?pemdaPmDash.masterSheets:[];const liveByName=new Map(liveSheets.map(x=>[String(x.title||x.sheetName||'').trim().replace(/\s+/g,' ').toLocaleUpperCase('en-US'),x]));
  const masterInventory=masterSheets.length?masterSheets:(pemdaPmDash.workbook?.needsSync&&fallback.length?fallback:[]);
  const sheetRows=masterInventory.length?masterInventory.map((x,i)=>{const sheetName=x.title||x.sheetName||`Sheet ${i+1}`;const current=liveByName.get(String(sheetName).trim().replace(/\s+/g,' ').toLocaleUpperCase('en-US'));const linked=Boolean(current&&exists&&!pemdaPmDash.workbook?.needsSync);return{sheetName,sheetId:current?.sheetId??x.sheetId,order:Number(x.index??x.order??i)+1,rowCount:Number(current?.rowCount??x.rowCount??x.dimension??0),columnCount:Number(current?.columnCount??x.columnCount??0),live:linked,sourceMaster:true};}):liveSheets.map((x,i)=>({sheetName:x.title||x.sheetName||`Sheet ${i+1}`,sheetId:x.sheetId,order:Number(x.index??i)+1,rowCount:x.rowCount,columnCount:x.columnCount,live:true,sourceMaster:false}));
  const list=document.getElementById('pemdaPmSheetList'),count=document.getElementById('pemdaPmSheetCount');if(count){const n=masterSheets.length|| (pemdaPmDash.workbook?.needsSync?fallback.length:liveSheets.length);count.textContent=masterSheets.length?`${n} sheet pada ID master aktif${pemdaPmDash.workbook?.needsSync?' · workbook perlu sinkronisasi':' · inventaris master terbaca'}`:`${n} sheet ${liveSheets.length?'terbaca dari workbook tertaut':'dari manifest lokal; master aktif belum terverifikasi'}`;}
  if(list)list.innerHTML=sheetRows.length?sheetRows.map(x=>`<button type="button" class="pemda-pm-sheet-card ${x.live?'available':'preview'}" data-pemda-pm-sheet="${escapeHtml(String(x.sheetName))}" ${x.live?'':'disabled'}><span class="pemda-pm-sheet-order">${x.order}</span><span class="pemda-pm-sheet-text"><b>${escapeHtml(x.sheetName)}</b><small>${x.live?`${Number(x.rowCount||0).toLocaleString('id-ID')} baris · ${Number(x.columnCount||0)} kolom · workbook aktif`:x.sourceMaster?`${Number(x.rowCount||0).toLocaleString('id-ID')} baris · master aktif · pratinjau sampai sinkronisasi selesai`:'Struktur lokal; belum terkonfirmasi dari Google Sheets aktif'}</small></span><span class="pemda-pm-sheet-action">${x.live?'Buka ':'Pratinjau'}</span></button>`).join(''):'<div class="pemda-pm-empty">Inventaris master belum dapat dimuat. Periksa ID Google Sheets aktif dan izin OAuth.</div>';
  const tbody=document.getElementById('pemdaPmSamplingBody');if(!tbody)return;
  if(!samples.length){tbody.innerHTML=`<tr><td colspan="11" class="pemda-pm-empty">Belum ada OPD sampling yang tersimpan untuk tahun ${escapeHtml(String(currentYear))}. Buka “KK Pemda & Sampling”, pilih OPD, isi dasar pemilihan, lalu simpan. Daftar ini akan terisi otomatis.</td></tr>`;return;}
  tbody.innerHTML=samples.map((r,i)=>{const sc=r.scores||{};return `<tr><td>${i+1}</td><td><b>${escapeHtml(r.opd||'OPD')}</b><small>${escapeHtml(r.sampleReason||'Dasar sampling belum tercatat')}</small><span class="pemda-pm-source-status">${escapeHtml(r.sourceAssessmentStatus||'Belum Mengisi')} · ${r.hasWorkbook?'Workbook PM terhubung':'Workbook PM belum terhubung'} · ${Number(r.pmReportCount||0)} laporan · ${Number(r.evidenceCount||0)} evidence</span></td><td>${pemdaPmScoreCell(sc.nilaiStrukturProses)}</td><td>${pemdaPmScoreCell(sc.nilaiMaturitas)}</td><td>${pemdaPmScoreCell(sc.mri)}</td><td>${pemdaPmScoreCell(sc.iepk)}</td><td>${pemdaPmScoreCell(sc.nilaiKapabilitasApip)}</td><td><span class="pemda-pm-stage ${pemdaPmStageClass(r.pm?.status)}">${escapeHtml(pemdaPmStatusLabel('pm',r.pm?.status))}</span></td><td><span class="pemda-pm-stage ${pemdaPmStageClass(r.qa?.status)}">${escapeHtml(pemdaPmStatusLabel('qa',r.qa?.status))}</span></td><td><span class="pemda-pm-stage ${r.isSample?pemdaPmStageClass(r.bpkp?.status):'pending'}">${escapeHtml(pemdaPmStatusLabel('bpkp',r.bpkp?.status))}</span></td><td><button type="button" class="pemda-pm-detail-btn" data-pemda-pm-detail="${escapeHtml(r.opdId)}">Detail / Verifikasi</button></td></tr>`;}).join('');
}
async function loadPemdaPmManifest(){
  if(pemdaPmManifestPromise)return pemdaPmManifestPromise;
  pemdaPmManifestPromise=fetch(`/kk-pm-full-workbook-manifest.json?v=pemda-kkpm-20261027-master28-sourceguard-v4&_=${Date.now()}`,{cache:'no-store'}).then(r=>{if(!r.ok)throw new Error('Manifest master belum dapat dimuat');return r.json();}).then(d=>Array.isArray(d.sheets)?d.sheets:[]).catch(()=>[]);
  pemdaPmDash.manifest=await pemdaPmManifestPromise;return pemdaPmDash.manifest;
}
const PEMDA_PM_ALLOWED_TARGETS=['T2','T3','T4'];

let pemdaEvidenceExcelSource=null;
let pemdaEvidenceExcelPromise=null;
async function loadPemdaEvidenceExcelSource(){
  if(pemdaEvidenceExcelSource)return pemdaEvidenceExcelSource;
  if(!pemdaEvidenceExcelPromise){
    pemdaEvidenceExcelPromise=fetch('/pemda-evidence-recommendations-2026.json?v=20261103-700',{cache:'no-cache'})
      .then(r=>{if(!r.ok)throw new Error(`Referensi evidence Pemda Excel tidak dapat dimuat (HTTP ${r.status})`);return r.json();})
      .then(d=>{if(d?.sourceColumn!=='L'||!d?.recommendations?.T2||!d?.recommendations?.T3||!d?.recommendations?.T4)throw new Error('Data kolom L Excel Pemda tidak lengkap');pemdaEvidenceExcelSource=d;return d;})
      .finally(()=>{pemdaEvidenceExcelPromise=null;});
  }
  return pemdaEvidenceExcelPromise;
}
function pemdaExcelGradeEvidence(target,parameter,grade){
  return pemdaEvidenceExcelSource?.recommendations?.[target]?.[`${parameter?.subCode||''}|${parameter?.paramId||''}`]?.[grade]||null;
}

const PEMDA_PM_TARGET_LABELS={T2:'T2 · KK3.2 — Keandalan Pelaporan Keuangan',T3:'T3 · KK3.3 — Pengamanan Aset Daerah',T4:'T4 · KK3.4 — Ketaatan Peraturan'};
function pemdaPmRole(){return String(currentUser?.role||'').toLowerCase();}
function pemdaPmCanUploadEvidence(){return ['admin','irban','auditor','ppupd'].includes(pemdaPmRole());}
function pemdaPmCanVerifyEvidence(){return ['admin','irban','auditor','ppupd','bpkp'].includes(pemdaPmRole());}
function pemdaPmCanDeleteEvidence(){return ['admin','irban','auditor','ppupd'].includes(pemdaPmRole());}
function pemdaPmMasterTarget(code){return (kkPmMaster?.targets||[]).find(t=>String(t.code)===String(code));}
function pemdaPmTargetParams(code){return pemdaPmMasterTarget(code)?.parameters||[];}
function pemdaPmCurrentParameter(){
  const target=document.getElementById('pemdaEvidenceTarget')?.value||'T2';
  const subCode=document.getElementById('pemdaEvidenceSubunsur')?.value||'';
  const pair=String(document.getElementById('pemdaEvidenceParam')?.value||'').split('|');
  return pemdaPmTargetParams(target).find(p=>String(p.subCode)===subCode&&String(p.paramId)===String(pair[1]||''))||null;
}
function renderPemdaPmEvidenceGuidance(){
  const panel=document.getElementById('pemdaEvidenceGuidance');
  if(!panel)return;
  const parameter=pemdaPmCurrentParameter();
  const grade=String(document.getElementById('pemdaEvidenceGrade')?.value||'C');
  const g=parameter?.grades?.[grade];
  const target=document.getElementById('pemdaEvidenceTarget')?.value||'T2';
  if(!g){panel.innerHTML='<p class="muted">Panduan grade ini belum tersedia pada master parameter. Muat ulang master KK PM.</p>';return;}
  const excelGrade=pemdaExcelGradeEvidence(target,parameter,grade);
  const evidence=excelGrade?.lines||[];
  panel.innerHTML=`<div class="wb-grade-card"><div class="wb-grade-head"><span class="kk-pm-grade-pill">${escapeHtml(grade)}</span><b>Level ${escapeHtml(String(g.level||({A:5,B:4,C:3,D:2,E:1})[grade]))}</b><span>${escapeHtml(g.stage||'')}</span></div><p>${escapeHtml(PEMDA_PM_TARGET_LABELS[target]||target)} · ${escapeHtml(parameter.uraianParameter||'')}</p><div class="wb-grade-grid"><div><b>Kriteria</b><p>${escapeHtml(g.kriteria||'Belum tersedia pada master.')}</p></div><div><b>Penjelasan</b><p>${escapeHtml(g.penjelasan||'Belum tersedia pada master.')}</p></div><div><b>Cara Pengujian</b><p>${escapeHtml(g.caraPengujian||'Belum tersedia pada master.')}</p></div><div><b>Evidence yang Disarankan</b>${evidence.length?`<ul>${evidence.map(e=>`<li>${escapeHtml(e)}</li>`).join('')}</ul>`:'<p>Belum ada rekomendasi eksplisit pada master untuk grade ini.</p>'}</div></div><small>${excelGrade?`Sumber: Excel 2026 · ${escapeHtml(pemdaEvidenceExcelSource.sheets[target])} · kolom L · baris ${excelGrade.row}`:'Sumber kolom L Excel belum termuat; rekomendasi tidak ditampilkan agar tidak keliru.'}</small></div>`;
}
function renderPemdaPmEvidenceSelectors(){
  const targetSelect=document.getElementById('pemdaEvidenceTarget'),subSelect=document.getElementById('pemdaEvidenceSubunsur'),paramSelect=document.getElementById('pemdaEvidenceParam');
  if(!targetSelect||!subSelect||!paramSelect)return;
  const target=PEMDA_PM_ALLOWED_TARGETS.includes(targetSelect.value)?targetSelect.value:'T2';targetSelect.value=target;
  const params=pemdaPmTargetParams(target);const oldSub=subSelect.value;const subs=new Map();
  params.forEach(p=>{const key=String(p.subCode||'');if(key&&!subs.has(key))subs.set(key,String(p.subunsur||`Subunsur ${key}`));});
  subSelect.innerHTML=subs.size?[...subs].map(([code,name])=>`<option value="${escapeHtml(code)}">${escapeHtml(code+' — '+name)}</option>`).join(''):'<option value="">Master parameter tidak tersedia</option>';
  if(subs.has(oldSub))subSelect.value=oldSub;
  const subCode=subSelect.value;const oldPair=paramSelect.value;
  const filtered=params.filter(p=>String(p.subCode)===String(subCode));
  paramSelect.innerHTML=filtered.length?filtered.map(p=>{const value=`${p.subCode}|${p.paramId}`;const label=`${p.paramId} — ${p.uraianParameter||p.subunsur||'Parameter'}`;return `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`;}).join(''):'<option value="">Parameter tidak tersedia</option>';
  if(filtered.some(p=>`${p.subCode}|${p.paramId}`===oldPair))paramSelect.value=oldPair;
  const ready=!!filtered.length;
  ['pemdaEvidenceSubunsur','pemdaEvidenceParam','pemdaEvidenceGrade'].forEach(id=>{const el=document.getElementById(id);if(el)el.disabled=!ready;});
  ['pemdaEvidenceInput','pemdaEvidenceUpload'].forEach(id=>{const el=document.getElementById(id);if(el)el.disabled=!ready||!pemdaPmCanUploadEvidence();});
  renderPemdaPmEvidenceGuidance();
}
function pemdaPmVerificationLabel(status){return ({diterima:'Diterima',diterima_catatan:'Diterima dengan Catatan',dikembalikan:'Dikembalikan'})[String(status||'')]||'Belum diverifikasi';}
function renderPemdaPmEvidenceFiles(){
  const list=document.getElementById('pemdaEvidenceFileList'),summary=document.getElementById('pemdaEvidenceSummary');if(!list)return;
  const files=Array.isArray(pemdaPmDash.evidenceFiles)?pemdaPmDash.evidenceFiles:[];const s=pemdaPmDash.evidenceSummary||{};
  if(summary)summary.innerHTML=[['Total Evidence',Number(s.total??files.length)],['Diterima',files.filter(f=>['diterima','diterima_catatan'].includes(f.verificationStatus)).length],['Dikembalikan',files.filter(f=>f.verificationStatus==='dikembalikan').length],['Menunggu Verifikasi',files.filter(f=>!f.verificationStatus).length]].map(([label,value])=>`<div><span>${escapeHtml(label)}</span><b>${Number(value).toLocaleString('id-ID')}</b></div>`).join('');
  const active=PEMDA_PM_ALLOWED_TARGETS.includes(pemdaPmDash.evidenceHistoryTarget)?pemdaPmDash.evidenceHistoryTarget:'T2';
  const tabs=document.getElementById('pemdaEvidenceHistoryTabs');if(tabs){tabs.querySelectorAll('[data-pemda-evidence-history-target]').forEach(btn=>{const target=btn.dataset.pemdaEvidenceHistoryTarget;const count=files.filter(f=>String(f.targetCode)===target).length;btn.setAttribute('aria-pressed',String(target===active));const span=btn.querySelector('span');if(span)span.textContent=String(count);});}
  if(pemdaPmDash.evidenceError){list.innerHTML=`<div class="pemda-pm-empty">${escapeHtml(pemdaPmDash.evidenceError)}</div>`;return;}

  // The history list is scoped to one target AND one parameter, never a whole target feed.
  const targetFiles=files.filter(file=>String(file.targetCode)===active);
  const params=pemdaPmTargetParams(active);
  const paramSelect=document.getElementById('pemdaEvidenceHistoryParameter');
  const levelSelect=document.getElementById('pemdaEvidenceHistoryLevel');
  const paramKey=p=>`${active}|${String(p.subCode||'')}|${String(p.paramId||'')}`;
  const fileSubCode=file=>String(file.subCode??file.subunsur??'');
  const countFor=p=>targetFiles.filter(file=>fileSubCode(file)===String(p.subCode||'')&&String(file.paramId||'')===String(p.paramId||'')).length;
  const validKeys=new Set(params.map(paramKey));
  let selectedKey=String(pemdaPmDash.evidenceHistoryParamKey||'');
  if(!validKeys.has(selectedKey)){
    const withFiles=params.find(p=>countFor(p)>0);
    const uploadTarget=document.getElementById('pemdaEvidenceTarget')?.value||'';
    const uploadSub=document.getElementById('pemdaEvidenceSubunsur')?.value||'';
    const uploadParam=String(document.getElementById('pemdaEvidenceParam')?.value||'').split('|')[1]||'';
    const uploadMatch=uploadTarget===active?params.find(p=>String(p.subCode)===uploadSub&&String(p.paramId)===uploadParam):null;
    const selected=withFiles||uploadMatch||params[0];
    selectedKey=selected?paramKey(selected):'';
    pemdaPmDash.evidenceHistoryParamKey=selectedKey;
  }
  if(paramSelect){
    const groups=new Map();params.forEach(p=>{const code=String(p.subCode||'');if(!groups.has(code))groups.set(code,[]);groups.get(code).push(p);});
    paramSelect.innerHTML=groups.size?[...groups].map(([code,group])=>{
      const name=String(group[0]?.subunsur||`Subunsur ${code}`);
      return `<optgroup label="${escapeHtml(code+' — '+name)}">${group.map(p=>{const count=countFor(p);const label=`${p.paramId} — ${p.uraianParameter||p.paramName||'Parameter'} (${count} file)`;return `<option value="${escapeHtml(paramKey(p))}" ${paramKey(p)===selectedKey?'selected':''}>${escapeHtml(label)}</option>`;}).join('')}</optgroup>`;
    }).join(''):'<option value="">Parameter belum tersedia dari master</option>';
    paramSelect.disabled=!params.length;
  }
  const selectedParam=params.find(p=>paramKey(p)===selectedKey);
  if(!selectedParam){list.innerHTML='<div class="pemda-pm-empty pemda-pm-evidence-empty-target"><b>Daftar parameter belum tersedia.</b><span>Muat ulang master KK PM, lalu coba lagi.</span></div>';return;}
  const parameterFiles=targetFiles.filter(file=>fileSubCode(file)===String(selectedParam.subCode||'')&&String(file.paramId||'')===String(selectedParam.paramId||''));
  const levelOptions=[{level:5,grade:'A',label:'Level 5 · Grade A'},{level:4,grade:'B',label:'Level 4 · Grade B'},{level:3,grade:'C',label:'Level 3 · Grade C'},{level:2,grade:'D',label:'Level 2 · Grade D'},{level:1,grade:'E',label:'Level 1 · Grade E'}];
  const levelCount=opt=>parameterFiles.filter(file=>Number(file.level||({A:5,B:4,C:3,D:2,E:1})[String(file.grade||'').toUpperCase()]||0)===opt.level).length;
  const uploadGrade=String(document.getElementById('pemdaEvidenceGrade')?.value||'C').toUpperCase();
  const uploadLevel=({A:5,B:4,C:3,D:2,E:1})[uploadGrade]||3;
  let selectedLevel=Number(pemdaPmDash.evidenceHistoryLevelKey||0);
  if(!levelOptions.some(opt=>opt.level===selectedLevel)){
    const firstWithFiles=levelOptions.find(opt=>levelCount(opt)>0);
    selectedLevel=firstWithFiles?firstWithFiles.level:uploadLevel;
    pemdaPmDash.evidenceHistoryLevelKey=String(selectedLevel);
  }
  if(levelSelect){levelSelect.innerHTML=levelOptions.map(opt=>`<option value="${opt.level}" ${opt.level===selectedLevel?'selected':''}>${opt.label} (${levelCount(opt)} file)</option>`).join('');levelSelect.disabled=!selectedParam;}
  const visibleFiles=parameterFiles.filter(file=>Number(file.level||({A:5,B:4,C:3,D:2,E:1})[String(file.grade||'').toUpperCase()]||0)===selectedLevel);
  const selectedLevelInfo=levelOptions.find(opt=>opt.level===selectedLevel)||levelOptions[2];
  const parameterTitle=`${selectedParam.paramId} — ${selectedParam.uraianParameter||selectedParam.paramName||'Parameter'}`;
  if(!visibleFiles.length){list.innerHTML=`<div class="pemda-pm-evidence-parameter-title"><span>${escapeHtml(PEMDA_PM_TARGET_LABELS[active]||active)}</span><b>${escapeHtml(parameterTitle)}</b><small>Subunsur ${escapeHtml(selectedParam.subCode||'—')} · ${escapeHtml(selectedLevelInfo.label)} · 0 file</small></div><div class="pemda-pm-empty pemda-pm-evidence-empty-target"><b>Belum ada evidence untuk parameter dan level ini.</b><span>Riwayat hanya menampilkan satu kombinasi parameter dan level. Pilih level lain atau unggah evidence dengan grade yang sesuai.</span></div>`;return;}
  const canVerify=pemdaPmCanVerifyEvidence(),canDelete=pemdaPmCanDeleteEvidence();
  list.innerHTML=`<div class="pemda-pm-evidence-parameter-title"><span>${escapeHtml(PEMDA_PM_TARGET_LABELS[active]||active)}</span><b>${escapeHtml(parameterTitle)}</b><small>Subunsur ${escapeHtml(selectedParam.subCode||'—')} · ${escapeHtml(selectedLevelInfo.label)} · ${visibleFiles.length} file</small></div>`+visibleFiles.map(file=>{
    const id=String(file.uploadId||'');const target=PEMDA_PM_TARGET_LABELS[file.targetCode]||file.targetCode;const status=file.verificationStatus||'';const statusClass=status==='diterima'?'done':status==='diterima_catatan'?'progress':status==='dikembalikan'?'warning':'pending';
    const verify=canVerify?`<div class="pemda-pm-evidence-verification"><label>Status Pemeriksaan<select data-pemda-evidence-status="${escapeHtml(id)}"><option value="" ${!status?'selected':''}>Pilih status…</option><option value="diterima" ${status==='diterima'?'selected':''}>Diterima</option><option value="diterima_catatan" ${status==='diterima_catatan'?'selected':''}>Diterima dengan Catatan</option><option value="dikembalikan" ${status==='dikembalikan'?'selected':''}>Dikembalikan</option></select></label><label>Nama Pemeriksa<input type="text" maxlength="100" data-pemda-evidence-examiner="${escapeHtml(id)}" value="${escapeHtml(file.verificationExaminer||'')}" placeholder="Nama pemeriksa"></label><label class="pemda-pm-evidence-note">Catatan Pemeriksa<textarea rows="2" maxlength="2000" data-pemda-evidence-note="${escapeHtml(id)}" placeholder="Wajib untuk status catatan/dikembalikan">${escapeHtml(file.verificationNote||'')}</textarea></label><button type="button" data-pemda-evidence-verify="${escapeHtml(id)}">Simpan Verifikasi</button></div>`:'';
    const del=canDelete?`<button type="button" class="danger" data-pemda-evidence-delete="${escapeHtml(id)}">Hapus</button>`:'';
    const retry=file.r2Saved?driveRetryButton(file,{type:'pemda_workbook_evidence'}):'';
    const sync=file.syncStatus==='done'?'Tersimpan di R2 + Google Drive':(file.syncStatus==='deleted'?'Dihapus':`Menunggu konfirmasi penyimpanan R2 + Google Drive (${file.syncStatus==='retrying'?'pengiriman otomatis diulang':'sedang diproses'})`);
    return `<article class="pemda-pm-evidence-card"><div class="pemda-pm-evidence-card-head"><div><span class="pemda-pm-evidence-target">${escapeHtml(target)}</span><h5>${escapeHtml(file.fileName||'Evidence')}</h5><p>Subunsur ${escapeHtml(file.subunsur||'—')} · Parameter ${escapeHtml(file.paramId||'—')} · Grade ${escapeHtml(file.grade||'—')} · Level ${Number(file.level||0)}</p></div><span class="pemda-pm-stage ${statusClass}">${escapeHtml(pemdaPmVerificationLabel(status))}</span></div><div class="pemda-pm-evidence-card-actions"><button type="button" class="evidence-preview-btn" data-preview-scope="pemda" data-upload-id="${escapeHtml(id)}" data-file-name="${escapeHtml(file.fileName||'Evidence')}" data-file-type="${escapeHtml(file.fileType||'application/octet-stream')}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.7-7 10-7 10 7 10 7-3.7 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg> Pratinjau</button><small>${escapeHtml(sync)}${file.syncError?' · '+escapeHtml(file.syncError):''}</small>${retry}${del}</div>${file.verificationExaminer?`<p class="pemda-pm-evidence-saved-verification">Pemeriksa: <b>${escapeHtml(file.verificationExaminer)}</b>${file.verificationNote?' · '+escapeHtml(file.verificationNote):''}</p>`:''}${verify}</article>`;
  }).join('');
}
async function loadPemdaPmTemplateConfig(forceRefresh=false){
  const panel=document.getElementById('pemdaPmTemplateAdminPanel');if(!panel)return;
  const role=pemdaPmRole(),canManage=['admin','irban'].includes(role);panel.hidden=!canManage;if(!canManage)return;
  try{
    const result=await callServerWithRetry('getKkPmTemplateConfig',{forceRefresh:Boolean(forceRefresh)},2);pemdaPmDash.templateConfig=result;pemdaPmDash.masterSheets=Array.isArray(result.masterSheets)?result.masterSheets:[];
    const input=document.getElementById('pemdaPmTemplateId'),link=document.getElementById('pemdaPmTemplateLink'),state=document.getElementById('pemdaPmTemplateValidationState'),updated=document.getElementById('pemdaPmTemplateUpdated'),sourceNote=document.getElementById('pemdaPmTemplateSourceNote');
    if(input&&(!input.value||!input.dataset.dirty))input.value=result.spreadsheetId||'';
    if(link){link.href=result.spreadsheetUrl||'#';link.textContent=result.spreadsheetId||'ID master belum dikonfigurasi';}
    if(sourceNote){const sourceText=result.source==='cloudflare-environment'?'Sumber aktif: GOOGLE_SHEETS_PM_TEMPLATE_ID dari Cloudflare (prioritas utama).':'Sumber aktif: konfigurasi D1/default karena GOOGLE_SHEETS_PM_TEMPLATE_ID belum diisi.';const liveText=Number.isFinite(Number(result.sheetCount))?`${Number(result.sheetCount)} sheet terbaca langsung dari ID aktif.`:'Metadata sheet belum terbaca.';const validationText=result.masterValidationOk?'Validasi tab inti dan formula berhasil.':(result.masterValidationError||'Master belum tervalidasi.');sourceNote.textContent=`${sourceText} ID: ${result.spreadsheetId||'(kosong)'}. ${liveText} Build backend: ${result.codeVersion||'TIDAK TERDETEKSI — backend lama belum memuat perbaikan ini'}. ${validationText}`;}
    if(state){state.textContent=result.masterValidationOk?`PM_2026 tervalidasi · ${Number(result.sheetCount||0)} sheet`:(result.codeVersion?`Master perlu diperiksa · ${Number(result.sheetCount||0)} sheet`:'Backend lama / belum terdiagnosis');state.className='pemda-pm-template-state'+(result.masterValidationOk?' success':' warning');}
    if(result.masterValidationError)pemdaPmTemplateStatus(`Diagnostik master ${result.spreadsheetId||''}: ${result.masterValidationError}`,'error');
    if(updated)updated.textContent=result.updatedAt?` · Diperbarui ${new Date(result.updatedAt).toLocaleString('id-ID')}${result.updatedBy?' oleh '+result.updatedBy:''}`:'';
    const bulk=document.getElementById('pemdaPmTemplateRefreshAll');if(bulk)bulk.hidden=!['admin','irban'].includes(role);
    const save=document.getElementById('pemdaPmTemplateUpdate');if(save)setUiLabel(save,'check','Validasi ID & Perbarui Semua Workbook');
    return result;
  }catch(err){const state=document.getElementById('pemdaPmTemplateValidationState');if(state){state.textContent='Gagal memuat konfigurasi';state.className='pemda-pm-template-state warning';}pemdaPmTemplateStatus('Gagal memuat konfigurasi master: '+(err.message||err),'error');return null;}
}
function pemdaPmTemplateStatus(message,state=''){const el=document.getElementById('pemdaPmTemplateStatus');if(el){el.textContent=message||'';el.className='pemda-pm-inline-status'+(state?' '+state:'');}}
async function loadPemdaPmEvidenceFiles(){
  try{const result=await callServer('getPemdaWorkbookEvidenceFiles',{year:currentYear});pemdaPmDash.evidenceFiles=Array.isArray(result.files)?result.files:[];pemdaPmDash.evidenceSummary=result.summary||{};pemdaPmDash.evidenceError='';}
  catch(err){pemdaPmDash.evidenceFiles=[];pemdaPmDash.evidenceSummary={};pemdaPmDash.evidenceError='Gagal memuat evidence Pemda: '+(err.message||err);}
  renderPemdaPmEvidenceFiles();
}
async function uploadPemdaPmEvidence(){
  if(!pemdaPmCanUploadEvidence())return pemdaPmEvidenceStatus('Akun ini hanya dapat melihat/verifikasi evidence Pemda.','error');
  const target=document.getElementById('pemdaEvidenceTarget')?.value||'';if(!PEMDA_PM_ALLOWED_TARGETS.includes(target))return pemdaPmEvidenceStatus('Hanya target T2–T4 (KK3.2–KK3.4) yang diizinkan.','error');
  const p=pemdaPmCurrentParameter();if(!p)return pemdaPmEvidenceStatus('Pilih subunsur dan parameter yang valid dari master KK PM.','error');
  const input=document.getElementById('pemdaEvidenceInput'),files=Array.from(input?.files||[]);if(!files.length)return pemdaPmEvidenceStatus('Pilih minimal satu file evidence terlebih dahulu.','error');
  const grade=String(document.getElementById('pemdaEvidenceGrade')?.value||'C');if(!['A','B','C','D','E'].includes(grade))return pemdaPmEvidenceStatus('Pilih grade evidence A sampai E.','error');
  const button=document.getElementById('pemdaEvidenceUpload');if(button)button.disabled=true;
  let ok=0,pending=0,failed=[];
  try{
    for(let i=0;i<files.length;i++){
      const file=files[i];if(file.size>10*1024*1024){failed.push(`${file.name}: melebihi 10 MB`);continue;}
      pemdaPmEvidenceStatus(`Mengunggah ${i+1}/${files.length}: ${file.name}`);
      pemdaPmDash.evidenceHistoryTarget=target;pemdaPmDash.evidenceHistoryParamKey=`${target}|${p.subCode}|${p.paramId}`;pemdaPmDash.evidenceHistoryLevelKey=String(({A:5,B:4,C:3,D:2,E:1})[grade]);
      const uploadId=crypto.randomUUID();const evidenceKey=`${target}|${p.subCode}|${p.paramId}`;
      const pendingRecord={type:'pemda_workbook_evidence',uploadId,year:currentYear,targetCode:target,subCode:p.subCode,paramId:p.paramId,evidenceKey,grade,level:String(({A:5,B:4,C:3,D:2,E:1})[grade]),subunsurName:p.subunsur||`Subunsur ${p.subCode}`,paramName:p.uraianParameter||`Parameter ${p.paramId}`,file,fileName:file.name,fileType:file.type||'application/octet-stream',createdAt:Date.now()};
      pendingUploadFiles.set(uploadId,file);if(!await savePendingUploadToIndexedDB(pendingRecord)){pendingUploadFiles.delete(uploadId);failed.push(`${file.name}: file tidak dapat diamankan di penyimpanan lokal browser`);continue;}
      try{const result=await callServerWithRetry('uploadPemdaWorkbookEvidence',{__binaryFile:file,year:currentYear,targetCode:target,subunsur:p.subCode,paramId:p.paramId,evidenceKey,grade,level:String(({A:5,B:4,C:3,D:2,E:1})[grade]),subunsurName:p.subunsur||`Subunsur ${p.subCode}`,paramName:p.uraianParameter||`Parameter ${p.paramId}`,fileName:file.name,fileType:file.type||'application/octet-stream',uploadId},3);if(result?.r2Saved&&result?.r2Key){pendingUploadFiles.delete(uploadId);await deletePendingUploadFromIndexedDB(uploadId);if(result?.syncStatus==='done')ok++;else pending++;}else{pendingRecord.r2Key=null;pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);pending++;}}
      catch(err){pendingRecord.lastError=err?.message||String(err);pendingRecord.nextRetryAt=Date.now()+5000;await savePendingUploadToIndexedDB(pendingRecord);failed.push(`${file.name}: ${err.message||err}`);}
    }
    if(input)input.value='';await loadPemdaPmEvidenceFiles();
    const message=`Upload selesai: ${ok} tersinkron${pending?`, ${pending} tersimpan di R2 menunggu sinkronisasi Drive`:''}${failed.length?`, ${failed.length} gagal`:''}.`;
    pemdaPmEvidenceStatus(message+(failed.length?' '+failed.slice(0,3).join(' · '):''),failed.length?'error':'success');
  }catch(err){pemdaPmEvidenceStatus('Upload gagal: '+(err.message||err),'error');}
  finally{if(button)button.disabled=false;renderPemdaPmEvidenceSelectors();}
}
function pemdaPmEvidenceStatus(message,state=''){const el=document.getElementById('pemdaPmEvidenceStatus');if(el){el.textContent=message||'';el.className='pemda-pm-inline-status'+(state?' '+state:'');}}
async function savePemdaPmEvidenceVerification(uploadId){
  const status=document.querySelector(`[data-pemda-evidence-status="${CSS.escape(uploadId)}"]`),examiner=document.querySelector(`[data-pemda-evidence-examiner="${CSS.escape(uploadId)}"]`),note=document.querySelector(`[data-pemda-evidence-note="${CSS.escape(uploadId)}"]`);
  if(!status||!examiner||!note)return;
  try{await callServerWithRetry('savePemdaWorkbookEvidenceVerification',{year:currentYear,uploadId,verificationStatus:status.value,verificationExaminer:examiner.value.trim(),verificationNote:note.value.trim()},3);await loadPemdaPmEvidenceFiles();pemdaPmEvidenceStatus('Verifikasi evidence Pemda berhasil disimpan.','success');}
  catch(err){pemdaPmEvidenceStatus('Gagal menyimpan verifikasi: '+(err.message||err),'error');}
}
async function deletePemdaPmEvidence(uploadId){
  if(!confirm('Hapus evidence Pemda ini dari penyimpanan R2 dan Google Drive?'))return;
  try{await callServerWithRetry('deletePemdaWorkbookEvidence',{year:currentYear,uploadId},3);await loadPemdaPmEvidenceFiles();pemdaPmEvidenceStatus('Evidence Pemda telah dihapus.','success');}
  catch(err){pemdaPmEvidenceStatus('Gagal menghapus evidence: '+(err.message||err),'error');}
}
async function retryPemdaPmEvidenceDrive(uploadId){await loadPemdaPmEvidenceFiles();return {queued:true,automatic:true};}

async function refreshPemdaPmWorkbooks({bulk=true,masterId=null,throwOnError=false,accountModal=false,retryOnly=false}={}){
  const role=pemdaPmRole(),canUpdate=['admin','irban'].includes(role);
  if(!canUpdate){const err=new Error('Pembaruan seluruh workbook hanya tersedia untuk akun Pemda (Super Admin Daerah) dan Irban.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
  if(!bulk){const err=new Error('Pembaruan master global harus memproses workbook Pemda dan seluruh OPD sekaligus.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
  if(kkPmBulkRefreshRunning){const err=new Error('Pembaruan sudah berjalan pada tab ini. Tunggu sampai selesai sebelum memulai proses lain.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
  const raw=String(masterId||document.getElementById('pemdaPmTemplateId')?.value||pemdaPmDash.templateConfig?.spreadsheetId||'').trim();
  const normalizedRequested=kkPmNormalizeSpreadsheetId(raw);
  if(!raw||!normalizedRequested){const err=new Error('Masukkan ID atau link master terlebih dahulu.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
  let retryState=kkPmReadBulkRetryState();
  if(retryOnly){
    if(!kkPmBulkRetryStatePending(retryState)||String(retryState.year)!==String(currentYear)){const err=new Error('Tidak ditemukan status pembaruan tertunda untuk tahun aktif. Jalankan pembaruan penuh terlebih dahulu.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
    if(kkPmNormalizeSpreadsheetId(retryState.masterId)!==normalizedRequested){const err=new Error('ID master berbeda dari proses tertunda. Demi keamanan, Retry tidak akan mengganti sumber master.');pemdaPmTemplateStatus(err.message,'error');if(throwOnError)throw err;return null;}
  }else{
    retryState={year:String(currentYear),masterId:normalizedRequested,retryAll:true,pendingPemda:true,pendingIds:[],lastError:'',startedAt:Date.now(),attempts:0};
    kkPmWriteBulkRetryState(retryState);
  }
  kkPmBulkRefreshRunning=true;
  const buttons=['pemdaPmTemplateRefreshAll','pemdaPmTemplateRetry','kkPmMasterUpdateAndSync','kkPmMasterRetryAndSync'];
  buttons.forEach(id=>{const button=document.getElementById(id);if(button)button.disabled=true;});
  let encounteredQuotaLimit=false;
  let progressStateSaved=false;
  let config=null,pemdaResult=null;
  const failedOpd=[],failedR2=[],failedDriveArchive=[];
  let updatedOpd=0,r2Updated=0,driveArchived=0,totalOpd=0;
  try{
    retryState.attempts=Number(retryState.attempts||0)+1;
    retryState.lastError='';
    retryState.lastAttemptAt=Date.now();
    kkPmWriteBulkRetryState(retryState);
    pemdaPmTemplateStatus(retryOnly?'Melanjutkan status tersimpan. Memeriksa master aktif sebelum melanjutkan workbook tertunda…':'Membaca GOOGLE_SHEETS_PM_TEMPLATE_ID lalu memvalidasi semua sheet aktual, formula inti, dan izin Google Drive…');
    config=await callServerWithRetry('updateKkPmTemplateConfig',{spreadsheetId:raw},3);
    if(config.codeVersion!=='20261028-sheets-quota-resumable-retry-v8')throw new Error('Backend Cloudflare belum memakai build Retry V8. Deploy source terbaru sebelum menjalankan pembaruan.');
    if(config.source!=='cloudflare-environment')throw new Error('Sumber aktif tidak berasal dari GOOGLE_SHEETS_PM_TEMPLATE_ID. Atur variable Production di Cloudflare lalu deploy ulang.');
    if(!config.masterValidationOk||!config.spreadsheetId)throw new Error(config.masterValidationError||'Master aktif belum tervalidasi.');
    const activeMasterId=kkPmNormalizeSpreadsheetId(config.spreadsheetId);
    if(activeMasterId!==normalizedRequested)throw new Error('ID master yang divalidasi backend berbeda dari ID yang dipilih. Pembaruan dihentikan untuk menghindari salah sumber.');
    if(retryState.masterId&&kkPmNormalizeSpreadsheetId(retryState.masterId)!==activeMasterId)throw new Error('Master aktif berubah setelah proses gagal. Retry dihentikan; jalankan validasi master baru untuk memulai batch yang baru.');
    retryState.masterId=activeMasterId;
    retryState.year=String(currentYear);
    kkPmWriteBulkRetryState(retryState);
    pemdaPmDash.templateConfig=config;pemdaPmDash.masterSheets=Array.isArray(config.masterSheets)?config.masterSheets:[];
    const link=document.getElementById('pemdaPmTemplateLink');if(link){link.href=config.spreadsheetUrl||'#';link.textContent=config.spreadsheetId||raw;}
    const updated=document.getElementById('pemdaPmTemplateUpdated');if(updated)updated.textContent=` · Diperbarui ${new Date(config.updatedAt||Date.now()).toLocaleString('id-ID')}${config.updatedBy?' oleh '+config.updatedBy:''}`;
    const state=document.getElementById('pemdaPmTemplateValidationState');if(state){state.textContent='Profil PM_2026 tervalidasi';state.className='pemda-pm-template-state success';}
    const input=document.getElementById('pemdaPmTemplateId');if(input){input.value=config.spreadsheetId||raw;delete input.dataset.dirty;}
    pemdaPmTemplateStatus(`Master valid (${Array.isArray(config.masterSheets)?config.masterSheets.length:'semua'} sheet). ${retryOnly?'Melanjutkan item tertunda':'Memperbarui workbook Pemda dan seluruh OPD'}…`);
    const needPemda=!retryOnly||Boolean(retryState.pendingPemda);
    if(needPemda){
      pemdaResult=await callServerWithRetry('createPemdaKkPmWorkbook',{year:currentYear,expectedTemplateSpreadsheetId:config.spreadsheetId,forceRefresh:true,forceTemplateRefresh:true,resumeIfCurrentMaster:true},3);
      if(pemdaResult?.status==='error')throw new Error(pemdaResult.message||'Sinkronisasi workbook Pemda gagal.');
      const pemdaNeedsRetry=Boolean(pemdaResult?.workbook?.r2MirrorError||pemdaResult?.workbook?.driveArchiveError);
      retryState.pendingPemda=pemdaNeedsRetry;
      r2Updated+=Number(pemdaResult?.workbook?.r2MirrorKey&&!pemdaResult?.workbook?.r2MirrorError?1:0);
      driveArchived+=Number(pemdaResult?.workbook?.driveArchiveStatus==='archived'?1:0);
      if(pemdaResult?.workbook?.r2MirrorError)failedR2.push(`Pemda: ${pemdaResult.workbook.r2MirrorError}`);
      if(pemdaResult?.workbook?.driveArchiveError)failedDriveArchive.push(`Pemda: ${pemdaResult.workbook.driveArchiveError}`);
      kkPmWriteBulkRetryState(retryState);progressStateSaved=true;
    }
    const targetsResult=await callServerWithRetry('getKkPmWorkbookRefreshTargets',{year:currentYear},2);
    const allTargets=Array.isArray(targetsResult?.targets)?targetsResult.targets:[];
    if(!allTargets.length)throw new Error('Server tidak menemukan daftar OPD. Tidak ada workbook OPD yang diproses; status tertunda tetap disimpan.');
    let targets=allTargets;
    if(retryOnly&&!retryState.retryAll){
      const pendingSet=new Set((Array.isArray(retryState.pendingIds)?retryState.pendingIds:[]).map(String));
      targets=allTargets.filter(target=>pendingSet.has(String(target.id)));
      const availableIds=new Set(allTargets.map(target=>String(target.id)));
      const stalePending=(Array.isArray(retryState.pendingIds)?retryState.pendingIds:[]).filter(id=>!availableIds.has(String(id)));
      if(stalePending.length){retryState.lastError=`Sebagian ID OPD tertunda tidak ditemukan pada daftar tahun ${currentYear}: ${stalePending.join(', ')}`;}
    }
    if(!retryOnly||retryState.retryAll){retryState.pendingIds=allTargets.map(target=>String(target.id));retryState.retryAll=false;}
    else if(!Array.isArray(retryState.pendingIds))retryState.pendingIds=[];
    totalOpd=targets.length;
    kkPmWriteBulkRetryState(retryState);progressStateSaved=true;
    if(!targets.length&&!retryState.pendingPemda){
      kkPmWriteBulkRetryState(null);
      const completedMsg='Tidak ada workbook OPD tertunda; semua workbook sebelumnya sudah berhasil diperbarui.';
      pemdaPmTemplateStatus(completedMsg,'success');if(accountModal)kkPmMasterUpdateStatus(completedMsg,'success');
      return {ok:true,config,pemdaResult,updatedOpd:0,totalOpd:0,failedOpd:[],failedR2,failedDriveArchive,driveArchived,r2Updated,totalR2:0};
    }
    let finished=0;const pool=2;
    for(let offset=0;offset<targets.length;offset+=pool){
      const batch=targets.slice(offset,offset+pool);
      const outcome=await Promise.all(batch.map(async target=>{
        try{
          const result=await callServerWithRetry('createKkPmSheets',{opdId:target.id,year:currentYear,expectedTemplateSpreadsheetId:config.spreadsheetId,massRefresh:true,forceRefresh:true,forceTemplateRefresh:true,resumeIfCurrentMaster:true},3);
          if(result?.status==='error')throw new Error(result.message||'Gagal sinkron');
          return {ok:true,target,result};
        }catch(error){
          if(/429|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|quota exceeded|Read requests per minute/i.test(String(error?.message||error)))encounteredQuotaLimit=true;
          return {ok:false,target,error};
        }
      }));
      const pendingSet=new Set((Array.isArray(retryState.pendingIds)?retryState.pendingIds:[]).map(String));
      for(const item of outcome){
        finished++;
        const id=String(item.target.id);
        if(item.ok){
          updatedOpd++;
          const wb=item.result?.kkPmData||{};
          if(wb.r2MirrorKey&&!wb.r2MirrorError)r2Updated++;
          if(wb.driveArchiveStatus==='archived')driveArchived++;
          const targetNeedsRetry=Boolean(wb.r2MirrorError||wb.driveArchiveError);
          if(!targetNeedsRetry)pendingSet.delete(id);else pendingSet.add(id);
          if(wb.r2MirrorError)failedR2.push(`${item.target.opd||id}: ${wb.r2MirrorError}`);
          if(wb.driveArchiveError)failedDriveArchive.push(`${item.target.opd||id}: ${wb.driveArchiveError}`);
          const row=(Array.isArray(rows)?rows:[]).find(r=>String(r.id)===id);
          if(row){let root={};try{root=typeof row.kkPmData==='string'?JSON.parse(row.kkPmData):(row.kkPmData||{});}catch{}row.kkPmData={...root,version:3,workbook:wb,workbookHistory:item.result.workbookHistory||root.workbookHistory||[]};}
        }else{
          pendingSet.add(id);
          failedOpd.push(`${item.target.opd||id}: ${item.error?.message||item.error}`);
        }
      }
      const futureIds=targets.slice(offset+pool).map(target=>String(target.id));
      futureIds.forEach(id=>pendingSet.add(id));
      retryState.pendingIds=[...pendingSet];
      retryState.retryAll=false;
      retryState.pendingPemda=Boolean(retryState.pendingPemda);
      retryState.lastError=failedOpd.length||failedR2.length||failedDriveArchive.length?'Sebagian item masih gagal atau perlu dicoba ulang.':'';
      kkPmWriteBulkRetryState(retryState);progressStateSaved=true;
      const pendingCount=kkPmBulkRetryPendingCount(retryState);
      const progress=`Master valid. Pemda ${retryState.pendingPemda?'perlu retry':'selesai'}; OPD ${Math.min(finished,targets.length)}/${targets.length} pada percobaan ini. Berhasil ${updatedOpd}, gagal ${failedOpd.length}; tertunda ${pendingCount=== 'semua'?'semua':pendingCount}.`;
      pemdaPmTemplateStatus(progress);if(accountModal)kkPmMasterUpdateStatus(progress);
      if(encounteredQuotaLimit)break;
    }
    try{await loadData();}catch{}
    if(!encounteredQuotaLimit)await loadPemdaPmDashboard(false);
    const pendingNow=kkPmBulkRetryStatePending(retryState);
    const hasFailures=failedOpd.length>0||failedR2.length>0||failedDriveArchive.length>0||pendingNow||encounteredQuotaLimit;
    const quotaHelp=encounteredQuotaLimit?' Google Sheets sedang membatasi pembacaan. Tunggu sebelum Retry; status workbook yang belum diproses tetap tersimpan.':'';
    const pendingDisplay=kkPmBulkRetryPendingCount(retryState);
    const msg=`Master ${config.spreadsheetId} tervalidasi. Pada percobaan ini: OPD berhasil ${updatedOpd}/${targets.length}, gagal ${failedOpd.length}${failedOpd.length?': '+failedOpd.slice(0,8).join(' · '):'.'} Mirror XLSX R2 berhasil ${r2Updated}, gagal ${failedR2.length}${failedR2.length?': '+failedR2.slice(0,5).join(' · '):'.'} File Drive lama berhasil diarsipkan ${driveArchived}, gagal ${failedDriveArchive.length}${failedDriveArchive.length?': '+failedDriveArchive.slice(0,5).join(' · '):'.'} Workbook tertunda: ${pendingDisplay==='semua'?'semua (daftar belum berhasil dibaca)':pendingDisplay}. Gunakan tombol Retry / Lanjutkan Pembaruan untuk memproses item tersisa; workbook sukses yang sudah sesuai master akan dilewati. Workbook lama tidak dihapus permanen dan evidence R2 tidak disentuh.${quotaHelp}`;
    if(!hasFailures)kkPmWriteBulkRetryState(null);else{retryState.lastError=msg;kkPmWriteBulkRetryState(retryState);}
    pemdaPmTemplateStatus(msg,hasFailures?'error':'success');pemdaPmDashStatus(msg,hasFailures?'error':'success');if(accountModal)kkPmMasterUpdateStatus(msg,hasFailures?'error':'success');
    const result={ok:!hasFailures,config,pemdaResult,updatedOpd,totalOpd:targets.length,failedOpd,failedR2,failedDriveArchive,driveArchived,r2Updated,totalR2:targets.length+Number(Boolean(pemdaResult))};
    if(throwOnError&&hasFailures)throw new Error(msg);
    return result;
  }catch(err){
    if(/429|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|quota exceeded|Read requests per minute/i.test(String(err?.message||err)))encounteredQuotaLimit=true;
    const quotaHelp=encounteredQuotaLimit?' Google Sheets sedang menerapkan batas baca. Tunggu hingga kuota pulih lalu tekan Retry / Lanjutkan Pembaruan; daftar tertunda disimpan.':' Status pembaruan yang tertunda tetap disimpan; perbaiki penyebab error lalu tekan Retry / Lanjutkan Pembaruan.';
    retryState=kkPmReadBulkRetryState()||retryState;
    if(retryState){retryState.lastError=String(err?.message||err);retryState.lastAttemptAt=Date.now();kkPmWriteBulkRetryState(retryState);progressStateSaved=true;}
    pemdaPmTemplateStatus('Pembaruan gagal: '+(err.message||err)+quotaHelp,'error');if(accountModal)kkPmMasterUpdateStatus('Pembaruan gagal: '+(err.message||err)+quotaHelp,'error');
    if(throwOnError)throw new Error((err.message||err)+quotaHelp);
    return null;
  }finally{
    kkPmBulkRefreshRunning=false;
    buttons.forEach(id=>{const button=document.getElementById(id);if(button)button.disabled=false;});
    kkPmUpdateBulkRetryButtons();
    if(!encounteredQuotaLimit)await loadPemdaPmTemplateConfig().catch(()=>{});
    renderPemdaPmDashboard();
  }
}

async function loadPemdaPmDashboard(showStatus=true,{forceMasterRefresh=false}={}){
  if(pemdaPmDash.loading)return;pemdaPmDash.loading=true;
  const refresh=document.getElementById('pemdaPmWorkbookRefresh');if(refresh)refresh.disabled=true;
  if(showStatus)pemdaPmDashStatus(`Memuat KK PM SPIP Pemda dan tarikan data OPD sampling tahun ${currentYear}...`);
  try{
    const [workflow,workbook]=await Promise.all([callServer('getPemdaWorkflow',{year:currentYear}),callServerWithRetry('getPemdaKkPmWorkbook',{year:currentYear,forceRefresh:Boolean(forceMasterRefresh)},2)]);
    pemdaPmDash.workflow=Array.isArray(workflow.rows)?workflow.rows:[];pemdaPmDash.workbook={...(workbook?.workbook||{}),exists:!!workbook?.exists,needsSync:!!workbook?.needsSync,needsSyncReason:workbook?.needsSyncReason||'',permissions:workbook?.permissions||{},version:Number(workbook?.version||0),updatedAt:Number(workbook?.updatedAt||0),updatedBy:workbook?.updatedBy||''};pemdaPmDash.sheets=Array.isArray(workbook.sheets)?workbook.sheets:[];pemdaPmDash.permissions=workbook.permissions||{canManage:['admin','irban'].includes(String(currentUser?.role||'')),canRefreshAll:['admin','irban'].includes(String(currentUser?.role||''))};pemdaPmDash.lastLoadedAt=Date.now();
    await loadPemdaPmManifest();
    try{await Promise.all([ensureKkPmMasterLoaded(false),loadPemdaEvidenceExcelSource()]);}catch(err){pemdaPmDash.evidenceError='Referensi KK PM atau kolom L Excel belum dapat dimuat: '+(err.message||err);}
    await Promise.all([loadPemdaPmTemplateConfig(forceMasterRefresh),loadPemdaPmEvidenceFiles()]);
    renderPemdaPmEvidenceSelectors();renderPemdaPmDashboard();
    if(showStatus)pemdaPmDashStatus(`Data tahun ${currentYear} berhasil dimuat. Workbook Pemda, workbook OPD, dan evidence Pemda disimpan terpisah.`, 'success');
  }catch(err){if(showStatus)pemdaPmDashStatus('Dashboard Pemda gagal memuat data: '+(err.message||err),'error');}
  finally{pemdaPmDash.loading=false;if(refresh)refresh.disabled=false;}
}
function openPemdaPmDashboard(){if(!currentUser){alert('Silakan login terlebih dahulu.');return;}const modal=document.getElementById('pemdaPmDashboardModal');if(!modal)return;modal.classList.add('active');loadPemdaPmDashboard(true);}
function closePemdaPmDashboard(){document.getElementById('pemdaPmDashboardModal')?.classList.remove('active');}
async function createOrSyncPemdaPmWorkbook(){
  if(!['admin','irban'].includes(pemdaPmRole()))return pemdaPmDashStatus('Hanya akun Pemda dan Irban yang dapat memperbarui workbook Pemda.','error');
  if(pemdaPmDash.creating)return;
  const existing=!!pemdaPmDash.workbook?.exists;
  const btn=document.getElementById(existing?'pemdaPmWorkbookSync':'pemdaPmWorkbookCreate');
  pemdaPmDash.creating=true;if(btn)btn.disabled=true;
  const approved=await window.kawalConfirmSpreadsheet({title:existing?'Sinkronkan Workbook Pemda?':'Buat Workbook Pemda?',description:`KK PM SPIP Pemda · Tahun ${currentYear}`,detail:existing?'Backend memeriksa revisi master sebelum menyinkronkan. Workbook lama disimpan sesuai mekanisme riwayat aplikasi.':'Backend memvalidasi master aktif untuk membuat satu workbook Pemda.',confirmText:existing?'Ya, Sinkronkan':'Ya, Buat Workbook'});
  if(!approved){pemdaPmDash.creating=false;if(btn)btn.disabled=false;renderPemdaPmDashboard();return;}
  pemdaPmDashStatus('Membaca GOOGLE_SHEETS_PM_TEMPLATE_ID langsung dari backend dan memvalidasi semua sheet master...');renderPemdaPmDashboard();
  try{
    const master=(await loadPemdaPmTemplateConfig(true))||{};
    if(!master.codeVersion)throw new Error('Backend Cloudflare Pages belum memuat perbaikan source binding. Deploy revisi terbaru yang menampilkan Build backend 20261028-sheets-quota-resumable-retry-v8, lalu tekan Muat Ulang. Sinkronisasi dihentikan agar tidak memakai backend lama.');
    if(master.source!=='cloudflare-environment')throw new Error('GOOGLE_SHEETS_PM_TEMPLATE_ID tidak terbaca sebagai sumber aktif Cloudflare. Atur variable/secret pada Production dan deploy ulang.');
    if(!master.masterValidationOk)throw new Error(master.masterValidationError||`Master ${master.spreadsheetId||'(kosong)'} belum lulus validasi tab/formula. Workbook tidak diganti.`);
    const activeMasterId=String(master.spreadsheetId||'');
    if(!activeMasterId)throw new Error('ID master aktif kosong. Sinkronisasi dihentikan.');
    const result=await callServerWithRetry('createPemdaKkPmWorkbook',{year:currentYear,expectedTemplateSpreadsheetId:activeMasterId,forceRefresh:true,forceTemplateRefresh:true,resumeIfCurrentMaster:true},3);
    if(result?.status==='error')throw new Error(result.message||'Sinkronisasi workbook Pemda gagal.');
    const actualMasterId=String(result.activeMasterSpreadsheetId||result.workbook?.templateSpreadsheetId||'');
    if(actualMasterId&&actualMasterId!==activeMasterId)throw new Error(`Pemeriksaan akhir gagal: master diminta ${activeMasterId}, tetapi workbook menyatakan sumber ${actualMasterId}. Periksa backend sebelum melanjutkan.`);
    pemdaPmDash.workbook={...(result.workbook||{}),exists:true,needsSync:!!result.needsSync,needsSyncReason:result.needsSyncReason||'',updatedAt:Number(result.updatedAt||Date.now()),updatedBy:result.updatedBy||'',permissions:{canManage:['admin','irban'].includes(String(currentUser?.role||'')),canRefreshAll:['admin','irban'].includes(String(currentUser?.role||''))}};pemdaPmDash.sheets=Array.isArray(result.sheets)?result.sheets:[];pemdaPmDash.lastLoadedAt=Date.now();await loadPemdaPmTemplateConfig(true);renderPemdaPmDashboard();pemdaPmDashStatus(`${result.message||'Workbook KK PM SPIP Pemda berhasil diverifikasi.'} Sumber master: ${activeMasterId}. Build: ${result.codeVersion||master.codeVersion}.`,'success');
  }
  catch(err){const quotaLimit=/429|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|quota exceeded|Read requests per minute/i.test(String(err?.message||err));pemdaPmDashStatus('Workbook Pemda belum berhasil dibuat/disinkronkan: '+(err.message||err)+(quotaLimit?' Google Sheets sedang membatasi permintaan baca; jangan ulangi klik dan coba lagi setelah sekitar 60 detik.':''),'error');if(!quotaLimit)await loadPemdaPmDashboard(false,{forceMasterRefresh:false});}
  finally{pemdaPmDash.creating=false;if(btn)btn.disabled=false;renderPemdaPmDashboard();}}
async function openPemdaPmWorkbook(sheetName=''){const win=window.open('about:blank','_blank');try{let d=await callServerWithRetry('getPemdaKkPmWorkbook',{year:currentYear},1);if(!d.exists||d.needsSync){if(!d.permissions?.canManage){throw new Error(d.needsSyncReason||'Workbook Pemda belum dibuat atau perlu disinkronkan oleh Irban/Super Admin.');}d=await callServerWithRetry('createPemdaKkPmWorkbook',{year:currentYear},2);}
  const wb=d.workbook||d;let url=wb.workbookUrl||(wb.workbookSpreadsheetId?`https://docs.google.com/spreadsheets/d/${encodeURIComponent(wb.workbookSpreadsheetId)}/edit`:'');if(!url)throw new Error('Server tidak mengembalikan tautan workbook Pemda.');if(sheetName){const sh=(d.sheets||[]).find(x=>String(x.title||'')===String(sheetName));if(!sh)throw new Error(`Sheet ${sheetName} tidak ditemukan pada workbook aktif.`);if(sh.sheetId!==undefined&&sh.sheetId!==null)url+=`#gid=${encodeURIComponent(sh.sheetId)}`;}
  if(win&&!win.closed)win.location.replace(url);else window.open(url,'_blank','noopener,noreferrer');
  await loadPemdaPmDashboard(false);
}catch(err){if(win&&!win.closed)win.close();pemdaPmDashStatus('Spreadsheet tidak dibuka: '+(err.message||err),'error');}}
document.getElementById('btnPemdaPmKk')?.addEventListener('click',openPemdaPmDashboard);
document.getElementById('pemdaPmDashboardClose')?.addEventListener('click',closePemdaPmDashboard);
document.getElementById('pemdaPmDashboardCloseFooter')?.addEventListener('click',closePemdaPmDashboard);
document.getElementById('pemdaPmTemplateId')?.addEventListener('input',e=>e.target.dataset.dirty='1');
async function confirmPemdaPmMasterRefresh(retryOnly=false){
  if(kkPmBulkRefreshRunning)return;
  const yes=await window.kawalConfirmSpreadsheet({
    title:retryOnly?'Lanjutkan Sinkronisasi Master?':'Sinkronkan Master ke Semua OPD?',
    description:`KK PM SPIP Pemda & seluruh OPD · Tahun ${currentYear}`,
    detail:retryOnly?'Lanjutkan workbook yang tertunda saja. Workbook yang sudah berhasil tetap digunakan.':'Validasi ID master Google Sheets, perbarui workbook Pemda dan seluruh OPD, simpan workbook lama sesuai riwayat, serta perbarui mirror XLSX R2.',
    confirmText:retryOnly?'Ya, Lanjutkan':'Ya, Sinkronkan Semua'
  });
  if(yes)await refreshPemdaPmWorkbooks({bulk:true,retryOnly});
}
document.getElementById('pemdaPmTemplateUpdate')?.addEventListener('click',()=>confirmPemdaPmMasterRefresh(false));
document.getElementById('pemdaPmTemplateRefreshAll')?.addEventListener('click',()=>confirmPemdaPmMasterRefresh(false));
document.getElementById('pemdaPmTemplateRetry')?.addEventListener('click',()=>confirmPemdaPmMasterRefresh(true));
kkPmUpdateBulkRetryButtons();
document.getElementById('pemdaPmTemplateOpenLink')?.addEventListener('click',()=>{const id=String(document.getElementById('pemdaPmTemplateId')?.value||pemdaPmDash.templateConfig?.spreadsheetId||'').trim();const found=id.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);const clean=found?found[1]:id;if(/^[A-Za-z0-9_-]{20,}$/.test(clean))window.open(`https://docs.google.com/spreadsheets/d/${encodeURIComponent(clean)}/edit`,'_blank','noopener,noreferrer');else pemdaPmTemplateStatus('ID/URL master belum valid.','error');});
document.getElementById('pemdaEvidenceTarget')?.addEventListener('change',()=>renderPemdaPmEvidenceSelectors());
document.getElementById('pemdaEvidenceSubunsur')?.addEventListener('change',()=>renderPemdaPmEvidenceSelectors());
document.getElementById('pemdaEvidenceParam')?.addEventListener('change',()=>renderPemdaPmEvidenceSelectors());
document.getElementById('pemdaEvidenceGrade')?.addEventListener('change',renderPemdaPmEvidenceGuidance);
document.getElementById('pemdaPmEvidenceRefresh')?.addEventListener('click',loadPemdaPmEvidenceFiles);
document.getElementById('pemdaEvidenceHistoryTabs')?.addEventListener('click',e=>{const btn=e.target.closest('[data-pemda-evidence-history-target]');if(!btn)return;const target=btn.dataset.pemdaEvidenceHistoryTarget;if(!PEMDA_PM_ALLOWED_TARGETS.includes(target))return;pemdaPmDash.evidenceHistoryTarget=target;pemdaPmDash.evidenceHistoryParamKey='';pemdaPmDash.evidenceHistoryLevelKey='';renderPemdaPmEvidenceFiles();});
document.getElementById('pemdaEvidenceHistoryParameter')?.addEventListener('change',e=>{const key=String(e.target.value||'');if(!key)return;const parts=key.split('|');if(parts.length!==3||!PEMDA_PM_ALLOWED_TARGETS.includes(parts[0]))return;pemdaPmDash.evidenceHistoryTarget=parts[0];pemdaPmDash.evidenceHistoryParamKey=key;pemdaPmDash.evidenceHistoryLevelKey='';renderPemdaPmEvidenceFiles();});
document.getElementById('pemdaEvidenceHistoryLevel')?.addEventListener('change',e=>{const level=Number(e.target.value||0);if(![1,2,3,4,5].includes(level))return;pemdaPmDash.evidenceHistoryLevelKey=String(level);renderPemdaPmEvidenceFiles();});
document.getElementById('pemdaEvidenceUpload')?.addEventListener('click',uploadPemdaPmEvidence);
document.getElementById('pemdaEvidenceFileList')?.addEventListener('click',e=>{const verify=e.target.closest('[data-pemda-evidence-verify]');if(verify){savePemdaPmEvidenceVerification(verify.dataset.pemdaEvidenceVerify);return;}const del=e.target.closest('[data-pemda-evidence-delete]');if(del){deletePemdaPmEvidence(del.dataset.pemdaEvidenceDelete);return;}});
document.getElementById('pemdaPmWorkbookRefresh')?.addEventListener('click',()=>loadPemdaPmDashboard(true,{forceMasterRefresh:true}));
document.getElementById('pemdaPmWorkbookCreate')?.addEventListener('click',createOrSyncPemdaPmWorkbook);
document.getElementById('pemdaPmWorkbookSync')?.addEventListener('click',createOrSyncPemdaPmWorkbook);
document.getElementById('pemdaPmWorkbookOpen')?.addEventListener('click',()=>openPemdaPmWorkbook());
document.getElementById('pemdaPmSamplingManage')?.addEventListener('click',async()=>{closePemdaPmDashboard();const modal=document.getElementById('pemdaWorkflowModal');modal?.classList.add('active');await loadPemdaWorkflow(true);});
document.getElementById('pemdaPmSheetList')?.addEventListener('click',e=>{const btn=e.target.closest('[data-pemda-pm-sheet]');if(btn&&!btn.disabled)openPemdaPmWorkbook(btn.dataset.pemdaPmSheet||'');});
document.getElementById('pemdaPmSamplingBody')?.addEventListener('click',async e=>{const btn=e.target.closest('[data-pemda-pm-detail]');if(!btn)return;closePemdaPmDashboard();document.getElementById('pemdaWorkflowModal')?.classList.add('active');await loadPemdaWorkflow(false);const row=pemdaWorkflowUi.rows.find(x=>String(x.opdId)===String(btn.dataset.pemdaPmDetail));if(row)renderPemdaWorkflowEditor(row);else pemdaWorkflowSetStatus('Detail OPD tidak tersedia pada cakupan akun ini.','error');});
document.addEventListener('click',e=>{if(e.target===document.getElementById('pemdaPmDashboardModal'))closePemdaPmDashboard();});

// ====== MODE NILAI RESMI BPKP TINGKAT PEMDA ======
(function initDashboardModes(){
  const byId=id=>document.getElementById(id);
  byId('modeInternalBtn')?.addEventListener('click',()=>setDashboardMode('internal'));
  byId('modeBpkpBtn')?.addEventListener('click',async()=>{await loadBpkpOfficialScore(true);setDashboardMode('bpkp');});
  const modal=byId('bpkpOfficialModal');
  const status=text=>{const e=byId('bpkpOfficialStatus');if(e)e.textContent=text||'';};
  const setLocked=locked=>{['bpkpOfficialSpip','bpkpOfficialMri','bpkpOfficialIepk','bpkpOfficialApip','bpkpOfficialBy','bpkpOfficialNote','bpkpOfficialFinalize'].forEach(id=>{const e=byId(id);if(e)e.disabled=!!locked;});if(byId('bpkpOfficialUnlock'))byId('bpkpOfficialUnlock').style.display=locked?'inline-flex':'none';if(byId('bpkpOfficialSave'))byId('bpkpOfficialSave').style.display=locked?'none':'inline-flex';if(byId('bpkpOfficialLockedNote')){byId('bpkpOfficialLockedNote').style.display=locked?'block':'none';byId('bpkpOfficialLockedNote').textContent=locked?'Nilai resmi telah dikunci. Gunakan tombol Buka Kunci untuk mengubah data; seluruh tindakan dicatat pada log audit.':'';}};
  const fill=score=>{byId('bpkpOfficialSpip').value=score?.spip??'';byId('bpkpOfficialMri').value=score?.mri??'';byId('bpkpOfficialIepk').value=score?.iepk??'';byId('bpkpOfficialApip').value=score?.apip??'';byId('bpkpOfficialBy').value=score?.updated_by||'Admin Inspektorat';byId('bpkpOfficialNote').value=score?.note||'';byId('bpkpOfficialFinalize').checked=false;setLocked(Number(score?.finalized||0)===1);};
  byId('btnBpkpOfficialInput')?.addEventListener('click',async()=>{await loadBpkpOfficialScore(true);fill(bpkpOfficialScore);byId('bpkpOfficialPassword').value='';const audit=byId('bpkpOfficialAudit');if(audit){audit.style.display='none';audit.innerHTML='';}status('Input nilai resmi Pemda untuk Tahun '+currentYear+'. Masukkan password admin lalu klik Muat Draft & Riwayat untuk mengambil draft yang tersimpan.');modal?.classList.add('active');});
  byId('bpkpOfficialLoadDraft')?.addEventListener('click',async()=>{
    const adminPassword=byId('bpkpOfficialPassword')?.value;if(!adminPassword){status('Masukkan password admin terlebih dahulu.');return;}
    const button=byId('bpkpOfficialLoadDraft');button.disabled=true;status('Memuat draft resmi dan riwayat audit...');
    try{
      const [draft,audit]=await Promise.all([callServer('getBpkpOfficialScoreAdmin',{year:currentYear,adminPassword}),callServer('getBpkpOfficialAudit',{year:currentYear,adminPassword})]);
      if(draft.score)fill(draft.score);else{fill(null);setLocked(false);}
      const box=byId('bpkpOfficialAudit');if(box){box.style.display='block';box.innerHTML='<strong>Riwayat perubahan nilai resmi (maksimal 10 catatan)</strong>'+(audit.entries||[]).map(entry=>`<div class="bpkp-audit-item"><b>${escapeHtml(entry.action||'aksi')}</b><span>${escapeHtml(entry.updatedBy||'Admin')} · ${entry.createdAt?new Date(entry.createdAt).toLocaleString('id-ID'):'waktu tidak tersedia'}</span><small>${escapeHtml(JSON.stringify(entry.payload||{}).slice(0,420))}</small></div>`).join('')||'<p>Belum ada riwayat.</p>';}
      status(draft.score?(Number(draft.score.finalized||0)===1?'Nilai resmi terkunci.':'Draft nilai berhasil dimuat.'):'Belum ada draft nilai untuk tahun ini.');
    }catch(err){status('Gagal memuat draft/riwayat: '+err.message);}
    finally{button.disabled=false;}
  });
  const close=()=>modal?.classList.remove('active');
  byId('bpkpOfficialClose')?.addEventListener('click',close);byId('bpkpOfficialCancel')?.addEventListener('click',close);
  byId('bpkpOfficialSave')?.addEventListener('click',async()=>{
    const btn=byId('bpkpOfficialSave');if(btn.disabled)return;
    const val=id=>byId(id)?.value;const adminPassword=val('bpkpOfficialPassword');
    const params={year:currentYear,spip:val('bpkpOfficialSpip'),mri:val('bpkpOfficialMri'),iepk:val('bpkpOfficialIepk'),apip:val('bpkpOfficialApip'),updatedBy:val('bpkpOfficialBy'),note:val('bpkpOfficialNote'),adminPassword,finalize:byId('bpkpOfficialFinalize')?.checked?'true':'false'};
    if(!adminPassword){status('Password admin wajib diisi.');return;}
    btn.disabled=true;btn.textContent='Menyimpan...';status('Memeriksa dan menyimpan nilai resmi...');
    try{const result=await callServerWithRetry('saveBpkpOfficialScore',params,1);bpkpOfficialScore=result.score||null;bpkpScoreLoadedAt=Date.now();bpkpScoreLoadedYear=String(currentYear);setDashboardMode(dashboardMode);fill(bpkpOfficialScore);status(result.message||'Nilai tersimpan.');byId('bpkpOfficialPassword').value='';}
    catch(err){status('Gagal menyimpan: '+err.message);}
    finally{btn.disabled=false;btn.textContent='Simpan Nilai';}
  });
  byId('bpkpOfficialUnlock')?.addEventListener('click',async()=>{const adminPassword=byId('bpkpOfficialPassword')?.value;if(!adminPassword){status('Masukkan password admin untuk membuka kunci.');return;}const btn=byId('bpkpOfficialUnlock');btn.disabled=true;try{const result=await callServerWithRetry('unlockBpkpOfficialScore',{year:currentYear,adminPassword,updatedBy:byId('bpkpOfficialBy')?.value||'Admin Inspektorat'},1);await loadBpkpOfficialScore(true);fill(bpkpOfficialScore);status(result.message||'Kunci dibuka.');}catch(err){status('Gagal membuka kunci: '+err.message);}finally{btn.disabled=false;}});
  document.addEventListener('click',event=>{if(event.target===modal)close();});
  loadBpkpOfficialScore(true).then(()=>setDashboardMode(dashboardMode)).catch(()=>{});
})();


// ===== UNIVERSAL SAFE MODAL CLOSE =====
// Capture before legacy listeners so all existing modal state and cleanup remain intact.
(function installSafeCloseConfirmation(){
  const overlay=document.getElementById('safeCloseOverlay');
  const yes=document.getElementById('safeCloseYes'),no=document.getElementById('safeCloseNo');
  if(!overlay||!yes||!no)return;
  let pendingClick=null, previousFocus=null, bypass=false;
  const isCloseButton=button=>{
    const text=(button.textContent||'').replace(/\s+/g,' ').trim().toLowerCase();
    return text==='tutup'||text==='tutup detail'||button.matches('.modal-close,.sheet-links-close')||/close(?:footer)?$/i.test(button.id||'');
  };
  function isModalRoot(el){return el?.matches?.('.modal-overlay,.sheet-links-overlay,.confirm-overlay,.safe-close-overlay')||false;}
  function requestClose(target){
    previousFocus=document.activeElement;
    pendingClick=target;
    const incomplete=pendingUploadFiles.size;
    document.getElementById('safeCloseMessage').textContent=incomplete
      ?`Masih ada ${incomplete} file yang belum dikonfirmasi tersimpan di R2. Menutup panel tidak menghentikan upload selama halaman tetap terbuka. Menutup browser dapat menghentikan kiriman; file disimpan di perangkat untuk dilanjutkan saat aplikasi dibuka kembali. Tetap tutup panel?`
      :'Pastikan Anda sudah selesai. Jika file telah tersimpan di R2, antrean Google Drive dapat tetap diproses oleh server setelah panel ditutup.';
    overlay.hidden=false;
    no.focus();
  }
  function dismiss(){overlay.hidden=true;pendingClick=null;if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});previousFocus=null;}
  no.addEventListener('click',dismiss);
  yes.addEventListener('click',()=>{
    const element=pendingClick;overlay.hidden=true;pendingClick=null;previousFocus=null;
    if(element){bypass=true;try{element.click();}finally{bypass=false;}}
  });
  overlay.addEventListener('click',e=>{if(e.target===overlay)dismiss();});
  document.addEventListener('keydown',e=>{
    if(overlay.hidden)return;
    if(e.key==='Escape'){e.preventDefault();dismiss();}
    else if(e.key==='Tab'){
      const buttons=[no,yes];const i=buttons.indexOf(document.activeElement);
      if(e.shiftKey&&i===0){e.preventDefault();yes.focus();}
      else if(!e.shiftKey&&i===1){e.preventDefault();no.focus();}
    }
  },true);
  document.addEventListener('click',e=>{
    if(bypass||!overlay.hidden)return;
    const target=e.target;
    const button=target?.closest?.('button');
    const root=target?.closest?.('.modal-overlay,.sheet-links-overlay,.confirm-overlay');
    if(!root||!isModalRoot(root)||!root.classList.contains('active'))return;
    if(button&&isCloseButton(button)){
      // Do not treat the deletion confirmation modal's own Cancel as a new close.
      e.preventDefault();e.stopImmediatePropagation();requestClose(button);
    }else if(target===root){
      e.preventDefault();e.stopImmediatePropagation();requestClose(root);
    }
  },true);
})();


// Persistent lightweight upload status when the user closes the evidence panel
// but keeps this browser tab open; does not claim the server has received the bytes.
(function installUploadActivityBadge(){
  const badge=document.createElement('div');badge.id='uploadActivityBadge';badge.hidden=true;
  badge.setAttribute('role','status');badge.setAttribute('aria-live','polite');
  badge.innerHTML='<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m-4 4 4-4 4 4"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg><span id="uploadActivityMessage"></span><span class="upload-activity-dot" aria-hidden="true"></span>';
  document.body.appendChild(badge);
  let lastCount=-1;
  const update=()=>{
    const count=pendingUploadFiles.size;
    badge.hidden=count===0;
    if(count!==lastCount){
      const text=document.getElementById('uploadActivityMessage');
      if(text)text.textContent=`${count} file belum terkonfirmasi R2 · upload/retry berjalan selama tab terbuka`;
      lastCount=count;
    }
  };
  updateUploadActivity=update;
  update();
})();
