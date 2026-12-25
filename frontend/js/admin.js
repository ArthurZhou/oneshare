// Admin Panel Management
//
// Seven tabs — Overview, ACL rules, Groups, Users, Shares, Trash, Audit.
// Each panel renders into #admin-content when its tab is activated; local
// search boxes filter already-rendered rows client-side (audit is server-
// paginated). Destructive actions go through a confirm dialog or inline
// two-step confirmation and feedback is shown with toasts instead of alert().

// Caches of the last-fetched records, so edit flows can look up raw values
// instead of re-parsing the DOM.
let aclData = [];
let groupData = [];
let userData = [];
let adminSharesData = [];
let trashData = { enabled: false, entries: [], total_bytes: 0 };
let aclEditingId = null;

// Switch to a specific admin tab (opening the panel if closed).
function openAdminAt(tab, opts = {}) {
  if (typeof openAdminPanel === 'function') {
    openAdminPanel(tab, opts);
  }
}

function switchAdminTab(tab, opts = {}) {
  const btn = document.querySelector(`.admin-tab[data-tab="${tab}"]`);
  if (!btn) return;
  document.querySelectorAll('.admin-tab').forEach((t) => t.classList.remove('active'));
  btn.classList.add('active');
  loadAdminPanel(tab, opts);
}

// ── UI helpers ──

// Toast feedback (top-right; does not block interaction).
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const dismiss = (el, immediate = false) => {
    if (!el || el._dismissed) return;
    el._dismissed = true;
    clearTimeout(el._timer);
    if (immediate) {
      el.remove();
      return;
    }
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 220);
  };

  // Cap visible toasts to 4 (dismiss oldest immediately/fade out if exceeded).
  const active = Array.from(container.querySelectorAll('.toast:not(.toast-out)'));
  while (active.length >= 4) {
    const oldest = active.shift();
    dismiss(oldest, true);
  }

  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  const len = String(message || '').length;
  let remaining = type === 'error'
    ? Math.min(7000, Math.max(4200, len * 65))
    : Math.min(4500, Math.max(2600, len * 50));
  let startedAt = 0;

  const startTimer = () => {
    if (el._dismissed) return;
    clearTimeout(el._timer);
    startedAt = Date.now();
    el._timer = setTimeout(() => dismiss(el), remaining);
  };

  el.addEventListener('mouseenter', () => {
    if (el._dismissed) return;
    clearTimeout(el._timer);
    remaining = Math.max(400, remaining - (Date.now() - startedAt));
  });
  el.addEventListener('mouseleave', startTimer);
  el.addEventListener('click', () => dismiss(el));

  container.appendChild(el);
  startTimer();
}

// Custom confirm dialog built on the global modal.
function confirmDialog(title, message, onConfirm) {
  showModal(
    title,
    `<div class="confirm-msg">${escapeHtml(message)}</div>`,
    async () => {
      hideModal();
      try { await onConfirm(); }
      catch (e) { showToast(e.message || String(e), 'error'); }
    },
    { okText: '确认', danger: true }
  );
}

// Attach a client-side filter to a search input that hides non-matching rows,
// updates an optional live count badge, and shows a "无匹配结果" empty state.
function wireSearch(inputId, rowSelector, opts = {}) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const countEl = opts.countId ? document.getElementById(opts.countId) : null;
  const unit = opts.unit || '项';
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    const rows = Array.from(document.querySelectorAll(rowSelector));
    let shown = 0;
    rows.forEach((row) => {
      const match = !q || row.textContent.toLowerCase().includes(q);
      row.style.display = match ? '' : 'none';
      if (match) shown++;
    });
    if (countEl) {
      countEl.textContent = q
        ? `显示 ${shown} / ${rows.length} ${unit}`
        : `${rows.length} ${unit}`;
    }
    const parent = rows[0] ? rows[0].parentElement : null;
    if (parent) {
      let emptyEl = parent.querySelector('.admin-empty.search-empty');
      if (q && rows.length > 0 && shown === 0) {
        if (!emptyEl) {
          emptyEl = document.createElement('div');
          emptyEl.className = 'admin-empty search-empty';
          emptyEl.textContent = '无匹配结果';
          parent.appendChild(emptyEl);
        }
        emptyEl.style.display = '';
      } else if (emptyEl) {
        emptyEl.style.display = 'none';
      }
    }
  });
}

// Update a tab button's label with a live item count, e.g. "访问控制 (12)".
function setTabCount(tab, count) {
  const btn = document.querySelector(`.admin-tab[data-tab="${tab}"]`);
  if (!btn) return;
  const base = {
    overview: '概览',
    acl: '访问控制',
    groups: '群组',
    users: '用户',
    shares: '分享',
    trash: '回收站',
    audit: '审计日志',
  }[tab] || tab;
  btn.textContent = count == null ? base : `${base} (${count})`;
}

let adminLoadSeq = 0;
let auditSearchTimer = null;
let auditSearchRestore = null;

async function loadAdminPanel(tab, opts = {}) {
  const seq = ++adminLoadSeq;
  if (tab !== 'audit') {
    clearTimeout(auditSearchTimer);
    auditSearchRestore = null;
  } else if (!opts.preserveAuditFocus) {
    auditSearchRestore = null;
  }

  const content = document.getElementById('admin-content');
  if (!content) return;
  content.classList.add('is-loading');
  const loadingTimer = setTimeout(() => {
    if (seq === adminLoadSeq) {
      content.innerHTML = '<div class="admin-loading">加载中…</div>';
    }
  }, 150);

  try {
    let html = '';
    switch (tab) {
      case 'overview': html = await renderOverviewPanel(); break;
      case 'acl': html = await renderAclPanel(opts); break;
      case 'groups': html = await renderGroupsPanel(); break;
      case 'users': html = await renderUsersPanel(); break;
      case 'shares': html = await renderAdminSharesPanel(); break;
      case 'trash': html = await renderTrashPanel(); break;
      case 'audit': html = await renderAuditPanel(); break;
    }
    if (seq !== adminLoadSeq) return;
    clearTimeout(loadingTimer);
    content.classList.remove('is-loading');
    content.innerHTML = html;
    switch (tab) {
      case 'overview': wireOverviewEvents(); break;
      case 'acl': wireAclEvents(opts); break;
      case 'groups': wireGroupEvents(); break;
      case 'users': wireUserEvents(); break;
      case 'shares': wireAdminSharesEvents(); break;
      case 'trash': wireTrashEvents(); break;
      case 'audit': wireAuditEvents(); break;
    }
  } catch (e) {
    if (seq !== adminLoadSeq) return;
    clearTimeout(loadingTimer);
    content.classList.remove('is-loading');
    content.innerHTML =
      `<div class="admin-empty">${iconSvg('alert-circle')} 加载失败: ${escapeHtml(e.message)}</div>`;
  }
}

// ── Overview panel ──

async function renderOverviewPanel() {
  const stats = await API.getAdminStats();
  const c = stats.counts || {};
  const trash = stats.trash || { enabled: false, item_count: 0, total_bytes: 0 };
  const rt = stats.runtime || {};
  const lf = rt.libfw || {};
  const recent = (stats.recent_audit || []).slice(0, 6);

  setTabCount('users', c.users || 0);
  setTabCount('groups', c.groups || 0);
  setTabCount('acl', c.acl_rules || 0);
  setTabCount('shares', c.active_shares || 0);
  setTabCount('audit', c.audit_entries || 0);
  if (trash.enabled) setTabCount('trash', trash.item_count || 0);

  const cards = [
    { label: '用户', value: c.users ?? 0, tab: 'users', icon: 'user' },
    { label: '活跃会话', value: c.active_sessions ?? 0, tab: 'users', icon: 'activity' },
    { label: '群组', value: c.groups ?? 0, tab: 'groups', icon: 'users' },
    { label: 'ACL 规则', value: c.acl_rules ?? 0, tab: 'acl', icon: 'shield' },
    { label: '有效分享', value: c.active_shares ?? 0, tab: 'shares', icon: 'share-2' },
    { label: '审计日志', value: c.audit_entries ?? 0, tab: 'audit', icon: 'file-text' },
  ];

  const cardsHtml = cards.map((card) => `
    <button type="button" class="stat-card" data-jump-tab="${card.tab}">
      <div class="stat-card-label">${iconSvg(card.icon)}<span>${escapeHtml(card.label)}</span></div>
      <div class="stat-card-value">${escapeHtml(String(card.value))}</div>
    </button>`).join('');

  const trashText = trash.enabled
    ? `已启用 · ${trash.item_count} 项 · ${formatSize(trash.total_bytes)}`
    : '未启用（可在 config.toml 配置 trash_dir）';

  const retentionText = rt.audit_retention_days > 0
    ? `${rt.audit_retention_days} 天`
    : '永久保留';

  const lfCompression = lf.compression ? `开启 (${lf.compress_level ?? 'default'})` : '关闭';
  const lfUploadCap = lf.max_upload_size > 0 ? formatSize(lf.max_upload_size) : '无限制';
  const lfFallbackCap = lf.max_fallback_bytes > 0 ? formatSize(lf.max_fallback_bytes) : '无限制';
  const lfLines = [
    `压缩: ${lfCompression}`,
    `并发: ${lf.concurrency ?? '—'}`,
    `分片: ${lf.chunk_size ? formatSize(lf.chunk_size) : '—'}`,
    `自动调优: ${lf.auto_tune ? '开启' : '关闭'}`,
    `上传上限: ${lfUploadCap}`,
    `浏览器回退上限: ${lfFallbackCap}`,
  ].map((s) => `<span>${escapeHtml(s)}</span>`).join('');

  const secBadge = (ok, label) =>
    `<span class="${ok ? 'admin-badge-ok' : 'admin-badge-warn'}">${iconSvg(ok ? 'check' : 'alert-circle')}<span>${escapeHtml(label)}: ${ok ? '已配置' : '未配置'}</span></span>`;

  const miniRows = recent.map((e) => {
    const danger = AUDIT_DANGER.has(e.action);
    return `<div class="admin-tr audit-tr">
      <span class="audit-ts">${escapeHtml(e.ts)}</span>
      <span class="audit-user">${escapeHtml(e.username)}</span>
      <span><span class="audit-action${danger ? ' audit-action-danger' : ''}">${escapeHtml(auditActionLabel(e.action))}</span></span>
      <span class="audit-path" title="${escapeHtml(e.path)}">${escapeHtml(e.path || '')}</span>
      <span class="audit-detail">${escapeHtml(e.detail || '')}</span>
    </div>`;
  }).join('');

  return `
    <div class="admin-toolbar">
      <span class="admin-count">${iconSvg('info')} 系统运行概览${rt.base_url ? ' · ' + escapeHtml(rt.base_url) : ''}</span>
      <div class="admin-actions">
        <button type="button" class="btn btn-sm" id="overview-cleanup">${iconSvg('rotate-ccw')}<span>立即清理过期数据</span></button>
        <button type="button" class="btn btn-sm" id="overview-refresh">${iconSvg('refresh-cw')}<span>刷新</span></button>
      </div>
    </div>

    <div class="admin-stats-grid">${cardsHtml}</div>

    <div class="admin-info-grid">
      <div class="admin-info-card">
        <div class="admin-info-label">${iconSvg('trash-2')} 回收站状态</div>
        <div class="admin-info-value">${escapeHtml(trashText)}</div>
      </div>
      <div class="admin-info-card">
        <div class="admin-info-label">${iconSvg('file-text')} 审计保留策略</div>
        <div class="admin-info-value">${escapeHtml(retentionText)}</div>
      </div>
      <div class="admin-info-card admin-info-wide">
        <div class="admin-info-label">${iconSvg('activity')} 传输引擎 (libfw)</div>
        <div class="admin-info-meta">${lfLines}</div>
      </div>
      <div class="admin-info-card admin-info-wide">
        <div class="admin-info-label">${iconSvg('shield')} 安全状态</div>
        <div class="security-badges">
          ${secBadge(!!rt.trusted_hosts_configured, 'trusted_hosts')}
          ${secBadge(!!rt.admin_user_configured, 'admin_user')}
          ${secBadge(!!rt.session_cookie_secure, 'session_cookie_secure')}
        </div>
      </div>
    </div>

    <div class="admin-mini-audit">
      <div class="admin-toolbar">
        <span class="admin-count">最近审计记录</span>
        <button type="button" class="btn btn-sm" data-jump-tab="audit">${iconSvg('file-text')}<span>查看完整日志</span></button>
      </div>
      <div class="admin-table">
        <div class="admin-th audit-th"><span>时间</span><span>用户</span><span>操作</span><span>路径</span><span>详情</span></div>
        <div>${miniRows || '<div class="admin-empty">暂无审计记录</div>'}</div>
      </div>
    </div>`;
}

function wireOverviewEvents() {
  document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminTab(btn.dataset.jumpTab));
  });
  document.getElementById('overview-refresh')?.addEventListener('click', () => loadAdminPanel('overview'));
  document.getElementById('overview-cleanup')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await API.runMaintenanceCleanup();
      showToast(
        `清理完成：会话 ${res.expired_sessions ?? 0}，分享 ${res.expired_shares ?? 0}，审计 ${res.pruned_audit ?? 0}`,
        'success'
      );
      await loadAdminPanel('overview');
    } catch (err) {
      btn.disabled = false;
      showToast('清理失败: ' + err.message, 'error');
    }
  });
}

// ── ACL panel ──

async function renderAclPanel(opts = {}) {
  aclEditingId = null;
  aclData = await API.getAcl();
  const [users, groups] = await Promise.all([API.getUsers(), API.getGroups()]);
  setTabCount('acl', aclData.length);

  const rows = aclData.map((entry) => {
    const isUser = entry.user_id != null;
    const name = escapeHtml(entry.user_name || entry.group_name || '?');
    const icon = isUser ? iconSvg('user') : iconSvg('users');
    const type = isUser ? 'user' : 'group';
    return `<div class="admin-tr" data-acl-id="${entry.id}">
      <span class="acl-path" title="${escapeHtml(entry.path || '/')}">${iconSvg('folder')} ${escapeHtml(entry.path || '/')}</span>
      <span class="acl-target">${icon} ${name} <span class="acl-type">${type}</span></span>
      <span class="acl-perm perm ${escapeHtml(entry.permission)}">${escapeHtml(entry.permission)}</span>
      <span class="admin-actions">
        <button class="btn btn-sm" data-edit-acl="${entry.id}" title="编辑规则">${iconSvg('edit-2')} 编辑</button>
        <button class="btn btn-sm btn-danger" data-remove-acl="${entry.id}" title="删除规则">${iconSvg('trash-2')}</button>
      </span>
    </div>`;
  }).join('');

  // SVG doesn't render inside <option> labels, so the pickers use plain text.
  const userOpts = users.map((u) =>
    `<option value="user:${u.id}">${escapeHtml(u.display_name)}</option>`).join('');
  const checkUserOpts = users.map((u) =>
    `<option value="${u.id}"${opts.checkUserId != null && String(opts.checkUserId) === String(u.id) ? ' selected' : ''}>${escapeHtml(u.display_name)}${u.is_admin ? ' (管理员)' : ''}</option>`).join('');
  const groupOpts = groups.map((g) =>
    `<option value="group:${g.id}">${escapeHtml(g.name)}${g.name === 'default' ? ' (指分配给未分配群组的用户)' : g.name === 'guest' ? ' (未授权的访问者)' : ''}</option>`).join('');

  const prefill = opts.prefillPath ? String(opts.prefillPath) : '';

  return `
    <div class="admin-toolbar">
      <input type="text" id="acl-search" class="admin-search" placeholder="搜索路径或目标…">
      <span class="admin-count" id="acl-count">${aclData.length} 条规则</span>
    </div>

    <form id="acl-form" class="admin-form" autocomplete="off">
      <div class="acl-path-row">
        <input type="text" id="acl-path" placeholder="/path/to/share" value="${escapeHtml(prefill)}" required>
        <button type="button" class="btn btn-sm" id="acl-browse-path" title="浏览目录">${iconSvg('folder')}<span>浏览</span></button>
      </div>
      <select id="acl-target">
        <option value="">— 选择目标 —</option>
        <optgroup label="用户">${userOpts}</optgroup>
        <optgroup label="群组">${groupOpts}</optgroup>
      </select>
      <select id="acl-permission">
        <option value="read">读取</option>
        <option value="write">写入</option>
      </select>
      <button type="submit" class="btn btn-primary" id="acl-submit">${iconSvg('plus')} 添加规则</button>
      <button type="button" class="btn" id="acl-cancel-edit" style="display:none">取消</button>
    </form>

    <div class="admin-table">
      <div class="admin-th">
        <span>路径</span><span>目标</span><span>权限</span><span></span>
      </div>
      <div id="acl-rows">${rows || '<div class="admin-empty">暂无访问控制规则 — 请在上方添加一条。</div>'}</div>
    </div>

    <div class="admin-check-box" id="acl-checker">
      <div class="admin-info-label">${iconSvg('shield')} 权限校验器</div>
      <form id="acl-check-form" class="admin-form" autocomplete="off">
        <select id="acl-check-user">
          <option value="guest"${opts.checkUserId === 'guest' ? ' selected' : ''}>guest (未登录访客)</option>
          ${checkUserOpts}
        </select>
        <div class="acl-path-row">
          <input type="text" id="acl-check-path" placeholder="/path/to/check" value="${escapeHtml(prefill || '/')}">
          <button type="button" class="btn btn-sm" id="acl-check-browse" title="浏览目录">${iconSvg('folder')}<span>浏览</span></button>
        </div>
        <button type="submit" class="btn btn-primary btn-sm" id="acl-check-submit">${iconSvg('search')}<span>校验权限</span></button>
      </form>
      <div id="acl-check-result"></div>
    </div>`;
}

function wireAclEvents(opts = {}) {
  const form = document.getElementById('acl-form');
  const pathInput = document.getElementById('acl-path');
  const targetSelect = document.getElementById('acl-target');
  const permSelect = document.getElementById('acl-permission');
  const submit = document.getElementById('acl-submit');
  const cancelEdit = document.getElementById('acl-cancel-edit');

  document.getElementById('acl-browse-path')?.addEventListener('click', () => {
    if (typeof showDirectoryPickerModal !== 'function') return;
    showDirectoryPickerModal({
      title: '选择 ACL 目录',
      initialPath: pathInput.value.trim().replace(/^\/+/, ''),
      okText: '选择此目录',
      requireWritable: false,
      allowRoot: true,
      onConfirm: (p) => {
        hideModal();
        pathInput.value = p ? '/' + p : '/';
        pathInput.focus();
      },
    });
  });

  function clearEdit() {
    aclEditingId = null;
    form.reset();
    form.classList.remove('editing');
    submit.innerHTML = `${iconSvg('plus')} 添加规则`;
    cancelEdit.style.display = 'none';
    document.querySelectorAll('.admin-tr.editing').forEach((r) => r.classList.remove('editing'));
  }

  function startEdit(entry) {
    aclEditingId = entry.id;
    pathInput.value = entry.path || '';
    targetSelect.value = entry.user_id != null ? `user:${entry.user_id}` : `group:${entry.group_id}`;
    permSelect.value = entry.permission;
    form.classList.add('editing');
    submit.innerHTML = `${iconSvg('check')} 保存`;
    cancelEdit.style.display = '';
    document.querySelectorAll('.admin-tr.editing').forEach((r) => r.classList.remove('editing'));
    const row = document.querySelector(`.admin-tr[data-acl-id="${entry.id}"]`);
    if (row) row.classList.add('editing');
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    pathInput.focus();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const path = pathInput.value.trim();
    const target = targetSelect.value;
    const perm = permSelect.value;
    if (!path || !target) { showToast('输入路径并选择目标', 'error'); return; }

    let userId = null, groupId = null;
    if (target.startsWith('user:')) userId = parseInt(target.slice(5), 10);
    else if (target.startsWith('group:')) groupId = parseInt(target.slice(6), 10);

    const editingId = aclEditingId;
    if (editingId != null) {
      const old = aclData.find((a) => a.id === editingId);
      if (old && old.path === path && old.user_id === userId && old.group_id === groupId && old.permission === perm) {
        clearEdit();
        showToast('无变化', 'info');
        return;
      }
    }

    try {
      if (editingId != null) {
        await API.updateAcl(editingId, path, userId, groupId, perm);
      } else {
        await API.setAcl(path, userId, groupId, perm);
      }
      aclEditingId = null;
      showToast(editingId != null ? '规则已更新' : '规则已添加', 'success');
      await loadAdminPanel('acl');
    } catch (err) {
      showToast('错误: ' + err.message, 'error');
    }
  });

  cancelEdit.addEventListener('click', clearEdit);

  document.querySelectorAll('[data-edit-acl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = aclData.find((a) => a.id === parseInt(btn.dataset.editAcl, 10));
      if (entry) startEdit(entry);
    });
  });

  document.querySelectorAll('[data-remove-acl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.removeAcl, 10);
      const entry = aclData.find((a) => a.id === id);
      const label = entry ? `${entry.path || '/'} → ${entry.user_name || entry.group_name}` : String(id);
      confirmDialog('删除访问控制规则', `删除规则 "${label}" 吗?\n该路径将不再通过此规则可访问。`, async () => {
        await API.removeAcl(id);
        showToast('规则已删除', 'success');
        await loadAdminPanel('acl');
      });
    });
  });

  wireSearch('acl-search', '#acl-rows .admin-tr', { countId: 'acl-count', unit: '条规则' });

  // ACL permission checker
  const checkForm = document.getElementById('acl-check-form');
  const checkUser = document.getElementById('acl-check-user');
  const checkPath = document.getElementById('acl-check-path');
  const checkResult = document.getElementById('acl-check-result');

  document.getElementById('acl-check-browse')?.addEventListener('click', () => {
    if (typeof showDirectoryPickerModal !== 'function') return;
    showDirectoryPickerModal({
      title: '选择待校验目录',
      initialPath: checkPath.value.trim().replace(/^\/+/, ''),
      okText: '选择此目录',
      requireWritable: false,
      allowRoot: true,
      onConfirm: (p) => {
        hideModal();
        checkPath.value = p ? '/' + p : '/';
        checkPath.focus();
      },
    });
  });

  checkForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const path = checkPath.value.trim() || '/';
    const userId = checkUser.value;
    if (checkResult) checkResult.innerHTML = `<div class="admin-loading">校验中…</div>`;
    try {
      const res = await API.checkAcl(path, userId);
      const groupsText = (res.effective_groups || []).length > 0
        ? res.effective_groups.map((g) => escapeHtml(g)).join('、') + (res.via_default ? ' (default 回落)' : '')
        : (res.is_admin ? '管理员（无视 ACL）' : '无');
      const rulesHtml = (res.matched_rules || []).length > 0
        ? res.matched_rules.map((r) => `
            <div class="admin-rule-hit${r.winning ? ' admin-rule-win' : ''}">
              <span>${iconSvg('folder')} ${escapeHtml(r.path || '/')}</span>
              <span>${escapeHtml(r.target)}</span>
              <span class="perm ${escapeHtml(r.permission)}">${escapeHtml(r.permission)}</span>
              <span>${r.winning ? '<span class="admin-tag">生效</span>' : ''}</span>
            </div>`).join('')
        : `<div class="admin-rule-empty">${res.is_admin ? '管理员默认拥有全部读写权限' : '无匹配规则'}</div>`;

      checkResult.innerHTML = `
        <div class="admin-check-result">
          <div class="admin-check-summary">
            <span class="${res.can_read ? 'admin-badge-ok' : 'admin-badge-warn'}">${iconSvg(res.can_read ? 'check' : 'x')}<span>读取: ${res.can_read ? '允许' : '拒绝'}</span></span>
            <span class="${res.can_write ? 'admin-badge-ok' : 'admin-badge-warn'}">${iconSvg(res.can_write ? 'check' : 'x')}<span>写入: ${res.can_write ? '允许' : '拒绝'}</span></span>
            <span class="admin-check-meta">对象: <strong>${escapeHtml(res.target_name)}</strong></span>
            <span class="admin-check-meta">生效群组: ${groupsText}</span>
            ${res.display_path != null ? `<span class="admin-check-meta">可见路径: <code>${escapeHtml(res.display_path || '/')}</code></span>` : ''}
          </div>
          <div class="admin-check-rules">${rulesHtml}</div>
        </div>`;
    } catch (err) {
      if (checkResult) checkResult.innerHTML = `<div class="admin-empty">校验失败: ${escapeHtml(err.message)}</div>`;
    }
  });

  if (opts.prefillPath) {
    pathInput.focus();
  } else if (opts.checkUserId != null) {
    const checker = document.getElementById('acl-checker');
    checker?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    checkPath?.focus();
  }
}

// ── Groups panel ──

async function renderGroupsPanel() {
  groupData = await API.getGroups();
  setTabCount('groups', groupData.length);

  const cards = groupData.map((g) => {
    const isDefault = g.name === 'default';
    const isGuest = g.name === 'guest';
    const isReserved = isDefault || isGuest;
    const count = typeof g.member_count === 'number' ? g.member_count : 0;
    const sub = [
      `${count} 个成员`,
      isDefault ? '授予权限给没有分配群组的用户' : '',
      isGuest ? '授予权限给未授权的访问者' : '',
      g.description || '',
    ].filter(Boolean).join(' · ');
    return `<div class="admin-card">
      <div class="admin-card-main">
        <span class="admin-card-icon">${iconSvg('users')}</span>
        <div>
          <div class="admin-card-title">
            ${escapeHtml(g.name)}
            ${isDefault ? '<span class="admin-tag">default</span>' : ''}
            ${isGuest ? '<span class="admin-tag">guest</span>' : ''}
          </div>
          <div class="admin-card-sub">${escapeHtml(sub)}</div>
        </div>
      </div>
      <span class="admin-actions">
        <button class="btn btn-sm" data-edit-group="${g.id}" title="编辑群组">${iconSvg('edit-2')} 编辑</button>
        <button class="btn btn-sm" data-manage-group="${g.id}" data-name="${escapeHtml(g.name)}"${isReserved ? ' disabled' : ''}>${iconSvg('user')} 管理</button>
        ${isReserved ? '' : `<button class="btn btn-sm btn-danger" data-delete-group="${g.id}" title="删除群组">${iconSvg('trash-2')}</button>`}
      </span>
    </div>`;
  }).join('');

  return `
    <div class="admin-toolbar">
      <input type="text" id="group-search" class="admin-search" placeholder="搜索群组…">
      <span class="admin-count" id="group-count">${groupData.length} 个群组</span>
    </div>

    <form id="group-form" class="admin-form" autocomplete="off">
      <input type="text" id="group-name" placeholder="群组名称" required>
      <input type="text" id="group-desc" placeholder="描述（可选）">
      <button type="submit" class="btn btn-primary">${iconSvg('plus')} 创建群组</button>
    </form>

    <div id="group-list">${cards || '<div class="admin-empty">暂无群组。</div>'}</div>`;
}

function showEditGroupModal(g) {
  const isReserved = g.name === 'default' || g.name === 'guest';
  showModal(`编辑群组 · ${g.name}`, `
    <label>群组名称:</label>
    <input type="text" id="eg-name" value="${escapeHtml(g.name)}"${isReserved ? ' disabled' : ''}>
    ${isReserved ? `<div class="confirm-note">保留群组 "${escapeHtml(g.name)}" 的名称不可更改，仅可修改描述。</div>` : ''}
    <label style="margin-top:12px">描述:</label>
    <input type="text" id="eg-desc" value="${escapeHtml(g.description || '')}" placeholder="描述（可选）">
  `, async () => {
    const nameInput = document.getElementById('eg-name');
    const descInput = document.getElementById('eg-desc');
    const name = isReserved ? g.name : nameInput.value.trim();
    const desc = descInput.value.trim();
    if (!name) {
      showModalInputError(nameInput, '群组名称不能为空');
      return;
    }
    try {
      await API.updateGroup(g.id, name, desc);
      hideModal();
      showToast('群组已更新', 'success');
      await loadAdminPanel('groups');
    } catch (e) {
      showToast('更新失败: ' + e.message, 'error');
    }
  }, { okText: '保存' });
}

function wireGroupEvents() {
  document.getElementById('group-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('group-name').value.trim();
    const desc = document.getElementById('group-desc').value.trim();
    if (!name) { showToast('输入群组名称', 'error'); return; }
    try {
      await API.createGroup(name, desc);
      showToast('群组已创建', 'success');
      await loadAdminPanel('groups');
    } catch (err) { showToast('错误: ' + err.message, 'error'); }
  });

  document.querySelectorAll('[data-edit-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.editGroup, 10);
      const g = groupData.find((x) => x.id === id);
      if (g) showEditGroupModal(g);
    });
  });

  document.querySelectorAll('[data-delete-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.deleteGroup, 10);
      const g = groupData.find((x) => x.id === id);
      const name = g ? g.name : String(id);
      confirmDialog('删除群组', `删除群组 "${name}" 吗?成员保留他们的账户;仅丢弃此群组及其访问控制权限。`, async () => {
        await API.deleteGroup(id);
        showToast('群组已删除', 'success');
        await loadAdminPanel('groups');
      });
    });
  });

  document.querySelectorAll('[data-manage-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      showGroupManage(parseInt(btn.dataset.manageGroup, 10), btn.dataset.name);
    });
  });

  wireSearch('group-search', '#group-list .admin-card', { countId: 'group-count', unit: '个群组' });
}

async function showGroupManage(groupId, groupName) {
  const isReserved = groupName === 'default' || groupName === 'guest';
  let users, members;
  try {
    [users, members] = await Promise.all([API.getUsers(), API.getGroupMembers(groupId)]);
  } catch (e) {
    showToast('加载群组成员失败: ' + e.message, 'error');
    return;
  }
  const memberIds = new Set(members.map((m) => m.id));

  const buildBody = () => {
    const reservedNote = isReserved
      ? `<div class="member-summary" style="color:var(--error)">${iconSvg('lock')} "${escapeHtml(groupName)}" 的成员身份是自动管理的，不能修改。</div>`
      : `<div class="member-summary">此群组中有 ${memberIds.size} / ${users.length} 个用户</div>`;

    const rows = users.slice()
      .sort((a, b) => (memberIds.has(b.id) - memberIds.has(a.id)) || a.display_name.localeCompare(b.display_name))
      .map((u) => {
        const isMember = memberIds.has(u.id);
        return `<div class="modal-user-row${isMember ? ' is-member' : ''}">
          <span>${iconSvg('user')} <strong>${escapeHtml(u.display_name)}</strong>
            ${isMember ? `<span class="member-tag">${iconSvg('check')} 成员</span>` : ''}
          </span>
          <button class="btn btn-sm ${isMember ? 'btn-danger' : 'btn-primary'}" ${isReserved ? 'disabled' : ''} data-toggle-membership="${u.id}" data-member="${isMember}">
            ${isMember ? '移除' : '+ 添加'}
          </button>
        </div>`;
      }).join('');

    return `${reservedNote}
      <input type="text" id="gm-search" class="admin-search" placeholder="搜索用户…" style="max-width:none;width:100%">
      <div class="member-list-wrap">${rows || '<div class="admin-empty">暂无用户</div>'}</div>`;
  };

  const wireModalList = (prevQuery = '') => {
    const searchInput = document.getElementById('gm-search');
    wireSearch('gm-search', '.modal-user-row');
    if (searchInput && prevQuery) {
      searchInput.value = prevQuery;
      searchInput.dispatchEvent(new Event('input'));
    }

    document.querySelectorAll('[data-toggle-membership]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (isReserved) return;
        const userId = parseInt(btn.dataset.toggleMembership, 10);
        const isMember = btn.dataset.member === 'true';
        const q = document.getElementById('gm-search')?.value || '';
        btn.disabled = true;
        try {
          if (isMember) {
            await API.removeUserFromGroup(userId, groupId);
            memberIds.delete(userId);
          } else {
            await API.addUserToGroup(userId, groupId);
            memberIds.add(userId);
          }
          showToast(isMember ? '已从群组中移除' : '已添加到群组', 'success');
          const modalBody = document.getElementById('modal-body');
          const prevScroll = modalBody.querySelector('.member-list-wrap')?.scrollTop || 0;
          modalBody.innerHTML = buildBody();
          wireModalList(q);
          const nextWrap = modalBody.querySelector('.member-list-wrap');
          if (nextWrap) nextWrap.scrollTop = prevScroll;
          // Refresh groups list behind the modal so member_count stays accurate.
          if (document.querySelector('.admin-tab[data-tab="groups"]')?.classList.contains('active')) {
            loadAdminPanel('groups');
          }
        } catch (e) {
          btn.disabled = false;
          showToast('错误: ' + e.message, 'error');
        }
      });
    });
  };

  showModal(`管理群组 · ${groupName}`, buildBody(), () => hideModal(), { okText: '完成' });
  wireModalList();
}

// ── Users panel ──

async function renderUsersPanel() {
  userData = await API.getUsers();
  const groups = await API.getGroups();
  groupData = groups;
  setTabCount('users', userData.length);

  // Build user → groups membership by reading each group's members.
  const memberships = {}; // userId -> [groupName, …]
  await Promise.all(groups.map(async (g) => {
    try {
      const members = await API.getGroupMembers(g.id);
      members.forEach((m) => {
        (memberships[m.id] = memberships[m.id] || []).push(g.name);
      });
    } catch (e) { /* ignore a failed group */ }
  }));

  const rows = userData.map((u) => {
    const initial = (u.display_name || '?').trim().charAt(0).toUpperCase() || '?';
    const myGroups = memberships[u.id] || [];
    const badges = myGroups.length > 0
      ? myGroups.map((n) => `<span class="group-badge">${escapeHtml(n)}</span>`).join('')
      : (u.is_admin
          ? '<span style="color:var(--muted)">—</span>'
          : '<span class="group-badge inherited" title="未分配显式群组，自动继承 default 群组权限">default (继承)</span>');
    const sess = typeof u.active_sessions === 'number' ? u.active_sessions : 0;
    const sessText = sess > 0 ? `${sess} 活跃` : '0';
    return `<div class="admin-tr" data-user-id="${u.id}">
      <span class="user-main">
        <span class="avatar">${escapeHtml(initial)}</span>
        <span class="user-meta-stack">
          <strong>${escapeHtml(u.display_name)}</strong>
          ${u.email ? `<span class="user-email">${escapeHtml(u.email)}</span>` : ''}
          ${u.created_at ? `<span class="user-created">${escapeHtml(u.created_at)}</span>` : ''}
        </span>
      </span>
      <span class="user-groups">${badges}</span>
      <span class="user-sessions${sess > 0 ? ' active' : ''}">${escapeHtml(sessText)}</span>
      <span class="user-role">${u.is_admin ? '<span class="admin-tag">管理员</span>' : '<span style="color:var(--muted)">成员</span>'}</span>
      <span class="admin-actions">
        <button type="button" class="btn btn-sm" data-user-groups="${u.id}" title="管理此用户的群组">${iconSvg('users')}<span>群组</span></button>
        <button type="button" class="btn btn-sm" data-user-check="${u.id}" title="校验此用户权限">${iconSvg('shield')}<span>查权</span></button>
        <button type="button" class="btn btn-sm btn-danger" data-user-revoke="${u.id}" title="强制下线（注销全部活跃会话）"${sess === 0 ? ' disabled' : ''}>${iconSvg('log-out')}<span>下线</span></button>
      </span>
    </div>`;
  }).join('');

  return `
    <div class="admin-toolbar">
      <input type="text" id="user-search" class="admin-search" placeholder="搜索用户…">
      <span class="admin-count" id="user-count">${userData.length} 个用户</span>
    </div>

    <div class="admin-table" id="user-table">
      <div class="admin-th"><span>用户</span><span>群组</span><span>会话</span><span>角色</span><span>操作</span></div>
      <div id="user-rows">${rows || '<div class="admin-empty">暂无用户</div>'}</div>
    </div>`;
}

function wireUserEvents() {
  wireSearch('user-search', '#user-rows .admin-tr', { countId: 'user-count', unit: '个用户' });

  document.querySelectorAll('[data-user-groups]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.userGroups, 10);
      const u = userData.find((x) => x.id === id);
      if (u) showUserGroupsModal(u);
    });
  });

  document.querySelectorAll('[data-user-check]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.userCheck, 10);
      switchAdminTab('acl', { checkUserId: id });
    });
  });

  document.querySelectorAll('[data-user-revoke]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = parseInt(btn.dataset.userRevoke, 10);
      const u = userData.find((x) => x.id === id);
      const name = u ? u.display_name : `#${id}`;
      confirmDialog('强制下线', `注销用户 "${name}" 的全部活跃会话？该用户需要重新登录。`, async () => {
        const res = await API.revokeUserSessions(id);
        showToast(`已注销 ${res.revoked ?? 0} 个会话`, 'success');
        await loadAdminPanel('users');
      });
    });
  });
}

async function showUserGroupsModal(user) {
  let groups;
  try {
    groups = await API.getGroups();
  } catch (e) {
    showToast('加载群组失败: ' + e.message, 'error');
    return;
  }
  const editable = groups.filter((g) => g.name !== 'default' && g.name !== 'guest');
  const memberGroupIds = new Set();
  await Promise.all(editable.map(async (g) => {
    try {
      const members = await API.getGroupMembers(g.id);
      if (members.some((m) => m.id === user.id)) memberGroupIds.add(g.id);
    } catch (e) { /* noop */ }
  }));

  const buildBody = () => {
    const summary = editable.length === 0
      ? '<div class="member-summary">当前没有可分配的自定义群组</div>'
      : `<div class="member-summary">已加入 ${memberGroupIds.size} / ${editable.length} 个群组${memberGroupIds.size === 0 && !user.is_admin ? '（将自动继承 default 群组权限）' : ''}</div>`;
    const rows = editable.map((g) => {
      const isMember = memberGroupIds.has(g.id);
      return `<div class="modal-user-row${isMember ? ' is-member' : ''}">
        <span>${iconSvg('users')} <strong>${escapeHtml(g.name)}</strong>
          ${g.description ? `<span class="user-email">${escapeHtml(g.description)}</span>` : ''}
          ${isMember ? `<span class="member-tag">${iconSvg('check')} 已加入</span>` : ''}
        </span>
        <button type="button" class="btn btn-sm ${isMember ? 'btn-danger' : 'btn-primary'}" data-toggle-user-group="${g.id}" data-member="${isMember}">
          ${isMember ? '移除' : '+ 加入'}
        </button>
      </div>`;
    }).join('');
    return `${summary}<div class="member-list-wrap">${rows || '<div class="admin-empty">请先在群组标签页创建群组</div>'}</div>`;
  };

  const wireList = () => {
    document.querySelectorAll('[data-toggle-user-group]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const groupId = parseInt(btn.dataset.toggleUserGroup, 10);
        const isMember = btn.dataset.member === 'true';
        btn.disabled = true;
        try {
          if (isMember) {
            await API.removeUserFromGroup(user.id, groupId);
            memberGroupIds.delete(groupId);
          } else {
            await API.addUserToGroup(user.id, groupId);
            memberGroupIds.add(groupId);
          }
          showToast(isMember ? '已移出群组' : '已加入群组', 'success');
          const modalBody = document.getElementById('modal-body');
          const prevScroll = modalBody.querySelector('.member-list-wrap')?.scrollTop || 0;
          modalBody.innerHTML = buildBody();
          wireList();
          const nextWrap = modalBody.querySelector('.member-list-wrap');
          if (nextWrap) nextWrap.scrollTop = prevScroll;
          if (document.querySelector('.admin-tab[data-tab="users"]')?.classList.contains('active')) {
            loadAdminPanel('users');
          }
        } catch (e) {
          btn.disabled = false;
          showToast('操作失败: ' + e.message, 'error');
        }
      });
    });
  };

  showModal(`管理用户群组 · ${user.display_name}`, buildBody(), () => hideModal(), { okText: '完成' });
  wireList();
}

// ── Shares panel ──

async function renderAdminSharesPanel() {
  adminSharesData = await API.listShares();
  setTabCount('shares', adminSharesData.length);

  const rows = adminSharesData.map((s) => {
    const sharePath = `${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`;
    const hasItems = s.items && s.items.length > 0;
    const contentTitle = hasItems
      ? `${s.name} · ${s.items.map((i) => i.name + (i.is_dir ? '/' : '')).join('、')}`
      : s.name;
    const contentHtml = hasItems
      ? `${iconSvg('share-2')} ${escapeHtml(s.name)} · ${s.items.map((i) => escapeHtml(i.name) + (i.is_dir ? '/' : '')).join('、')}`
      : `${s.is_dir ? iconSvg('folder') : fileIcon(s.name)} ${escapeHtml(s.name)}`;
    const rem = typeof formatRemaining === 'function' ? formatRemaining(s.expires_at) : (s.expires_at || '永久有效');
    const expiresHtml = s.expires_at
      ? `<span title="${escapeHtml(s.expires_at)}">${escapeHtml(rem)}</span>`
      : '<span>永久有效</span>';
    const pathHtml = s.path ? `<span class="share-path" title="${escapeHtml(s.path)}">${escapeHtml(s.path)}</span>` : '';
    return `
      <div class="share-row" data-token="${escapeHtml(s.token)}" data-timed="${s.expires_at ? '1' : '0'}">
        <div class="share-main">
          <div class="share-name" title="${escapeHtml(contentTitle)}">${contentHtml}</div>
          <div class="share-meta">
            <span>${iconSvg('user')} ${escapeHtml(s.creator)}</span>
            ${expiresHtml}
            ${pathHtml}
            <a href="${escapeHtml(sharePath)}" target="_blank" rel="noopener noreferrer">${escapeHtml('/s/' + s.token.slice(0, 12))}…</a>
          </div>
        </div>
        <div class="share-actions">
          <button type="button" class="btn btn-sm" data-adm-share-copy title="复制链接">${iconSvg('copy')}</button>
          <button type="button" class="btn btn-sm" data-adm-share-open title="打开">${iconSvg('globe')}</button>
          <button type="button" class="btn btn-sm btn-danger" data-adm-share-revoke title="撤销分享">${iconSvg('trash-2')}</button>
        </div>
      </div>`;
  }).join('');

  return `
    <div class="admin-toolbar">
      <input type="text" id="admin-shares-search" class="admin-search" placeholder="搜索分享名称/路径/创建者…">
      <select id="admin-shares-filter" class="admin-search" style="max-width:140px">
        <option value="all">全部</option>
        <option value="timed">限时</option>
        <option value="permanent">永久</option>
      </select>
      <span class="admin-count" id="admin-shares-count">${adminSharesData.length} 条分享</span>
      <button type="button" class="btn btn-sm" id="admin-shares-refresh">${iconSvg('refresh-cw')}<span>刷新</span></button>
    </div>
    <div class="shares-list" id="admin-shares-list">
      ${rows || '<div class="admin-empty">暂无有效分享链接</div>'}
    </div>`;
}

function wireAdminSharesEvents() {
  const searchInput = document.getElementById('admin-shares-search');
  const filterSelect = document.getElementById('admin-shares-filter');
  const countEl = document.getElementById('admin-shares-count');
  const listEl = document.getElementById('admin-shares-list');

  const applySharesFilter = () => {
    const q = (searchInput?.value || '').trim().toLowerCase();
    const mode = filterSelect?.value || 'all';
    const rows = Array.from(document.querySelectorAll('#admin-shares-list .share-row'));
    let shown = 0;
    rows.forEach((row) => {
      const matchText = !q || row.textContent.toLowerCase().includes(q);
      const isTimed = row.dataset.timed === '1';
      const matchMode = mode === 'all' || (mode === 'timed' && isTimed) || (mode === 'permanent' && !isTimed);
      const show = matchText && matchMode;
      row.style.display = show ? '' : 'none';
      if (show) shown++;
    });
    if (countEl) {
      countEl.textContent = (q || mode !== 'all')
        ? `显示 ${shown} / ${rows.length} 条分享`
        : `${rows.length} 条分享`;
    }
    if (listEl) {
      let emptyEl = listEl.querySelector('.admin-empty.search-empty');
      if ((q || mode !== 'all') && rows.length > 0 && shown === 0) {
        if (!emptyEl) {
          emptyEl = document.createElement('div');
          emptyEl.className = 'admin-empty search-empty';
          emptyEl.textContent = '无匹配分享';
          listEl.appendChild(emptyEl);
        }
        emptyEl.style.display = '';
      } else if (emptyEl) {
        emptyEl.style.display = 'none';
      }
    }
  };

  searchInput?.addEventListener('input', applySharesFilter);
  filterSelect?.addEventListener('change', applySharesFilter);
  document.getElementById('admin-shares-refresh')?.addEventListener('click', () => loadAdminPanel('shares'));

  document.querySelectorAll('[data-adm-share-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = btn.closest('.share-row');
      const s = adminSharesData.find((x) => x.token === row.dataset.token);
      if (s && typeof copyText === 'function') {
        copyText(`${location.origin}${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`, btn);
      }
    });
  });

  document.querySelectorAll('[data-adm-share-open]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const row = btn.closest('.share-row');
      const s = adminSharesData.find((x) => x.token === row.dataset.token);
      if (s) window.open(`${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`, '_blank', 'noopener,noreferrer');
    });
  });

  document.querySelectorAll('[data-adm-share-revoke]').forEach((btn) => {
    let confirmTimer = null;
    let armed = false;
    const origHtml = btn.innerHTML;
    btn.addEventListener('click', async () => {
      if (!armed) {
        armed = true;
        btn.textContent = '确认?';
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          armed = false;
          btn.innerHTML = origHtml;
        }, 3000);
        return;
      }
      clearTimeout(confirmTimer);
      armed = false;
      btn.disabled = true;
      const row = btn.closest('.share-row');
      const token = row.dataset.token;
      try {
        await API.revokeShare(token);
        adminSharesData = adminSharesData.filter((x) => x.token !== token);
        setTabCount('shares', adminSharesData.length);
        row.classList.add('removing');
        showToast('分享已撤销', 'success');
        setTimeout(() => {
          row.remove();
          if (!document.querySelector('#admin-shares-list .share-row')) {
            if (listEl) listEl.innerHTML = '<div class="admin-empty">暂无有效分享链接</div>';
          }
          applySharesFilter();
        }, 160);
      } catch (e) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        showToast('撤销失败: ' + e.message, 'error');
      }
    });
  });
}

// ── Trash panel ──

async function renderTrashPanel() {
  trashData = await API.getTrash();
  const entries = trashData.entries || [];
  setTabCount('trash', trashData.enabled ? entries.length : null);

  if (!trashData.enabled) {
    return `
      <div class="admin-empty" style="text-align:left;line-height:1.7">
        <div style="font-weight:900;margin-bottom:6px">${iconSvg('trash-2')} 回收站未启用</div>
        <div>启用后，删除文件或文件夹时将移入回收站目录而非立即永久删除，方便管理员随时恢复。</div>
        <div style="margin-top:8px;color:var(--muted)">请在 <code>config.toml</code> 的 <code>[server]</code> 段添加配置并重启服务：</div>
        <pre style="margin-top:8px;padding:10px 12px;background:var(--secondary-bg);border:1px solid var(--line);font-family:inherit">[server]\ntrash_dir = ".trash"</pre>
      </div>`;
  }

  const rows = entries.map((e) => `
    <div class="admin-tr trash-tr" data-trash-path="${escapeHtml(e.path)}">
      <span class="acl-path" title="${escapeHtml(e.path)}">${e.is_dir ? iconSvg('folder') : fileIcon(e.name)} ${escapeHtml(e.path)}</span>
      <span class="trash-size">${e.is_dir ? '文件夹' : formatSize(e.size)}</span>
      <span class="audit-ts">${escapeHtml(e.deleted_at || '')}</span>
      <span class="admin-actions">
        <button type="button" class="btn btn-sm" data-trash-restore="${escapeHtml(e.path)}" title="恢复到原位置">${iconSvg('rotate-ccw')}<span>恢复</span></button>
        <button type="button" class="btn btn-sm btn-danger" data-trash-delete="${escapeHtml(e.path)}" title="彻底删除">${iconSvg('trash-2')}<span>彻底删除</span></button>
      </span>
    </div>`).join('');

  return `
    <div class="admin-toolbar">
      <input type="text" id="trash-search" class="admin-search" placeholder="搜索路径…">
      <span class="admin-count" id="trash-count">${entries.length} 项 · ${formatSize(trashData.total_bytes || 0)}</span>
      <div class="admin-actions">
        <button type="button" class="btn btn-sm" id="trash-refresh">${iconSvg('refresh-cw')}<span>刷新</span></button>
        <button type="button" class="btn btn-sm btn-danger" id="trash-empty"${entries.length === 0 ? ' disabled' : ''}>${iconSvg('trash-2')}<span>清空回收站</span></button>
      </div>
    </div>

    <div class="admin-table" id="trash-table">
      <div class="admin-th trash-th"><span>原路径</span><span>大小</span><span>删除时间</span><span>操作</span></div>
      <div id="trash-rows">${rows || '<div class="admin-empty">回收站为空</div>'}</div>
    </div>`;
}

function wireTrashEvents() {
  if (!trashData.enabled) return;
  wireSearch('trash-search', '#trash-rows .admin-tr', { countId: 'trash-count', unit: '项' });

  document.getElementById('trash-refresh')?.addEventListener('click', () => loadAdminPanel('trash'));
  document.getElementById('trash-empty')?.addEventListener('click', () => {
    confirmDialog('清空回收站', `确定永久删除回收站中的全部 ${trashData.entries.length} 项吗？此操作不可恢复。`, async () => {
      const res = await API.deleteTrash({ all: true });
      showToast(`已清空回收站（${res.deleted ?? 0} 项）`, 'success');
      await loadAdminPanel('trash');
    });
  });

  document.querySelectorAll('[data-trash-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const path = btn.dataset.trashRestore;
      btn.disabled = true;
      try {
        await API.restoreTrash(path);
        showToast('已恢复: ' + path, 'success');
        await loadAdminPanel('trash');
      } catch (e) {
        btn.disabled = false;
        if (e && e.status === 409) {
          showToast('恢复失败：原位置已存在同名文件或目录', 'error');
        } else {
          showToast('恢复失败: ' + e.message, 'error');
        }
      }
    });
  });

  document.querySelectorAll('[data-trash-delete]').forEach((btn) => {
    let confirmTimer = null;
    let armed = false;
    const origHtml = btn.innerHTML;
    btn.addEventListener('click', async () => {
      if (!armed) {
        armed = true;
        btn.textContent = '确认?';
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          armed = false;
          btn.innerHTML = origHtml;
        }, 3000);
        return;
      }
      clearTimeout(confirmTimer);
      armed = false;
      btn.disabled = true;
      const path = btn.dataset.trashDelete;
      const row = btn.closest('.admin-tr');
      try {
        await API.deleteTrash({ path });
        trashData.entries = (trashData.entries || []).filter((x) => x.path !== path);
        setTabCount('trash', trashData.entries.length);
        showToast('已彻底删除', 'success');
        if (row) {
          row.classList.add('removing');
          setTimeout(() => {
            loadAdminPanel('trash');
          }, 160);
        } else {
          await loadAdminPanel('trash');
        }
      } catch (e) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        showToast('删除失败: ' + e.message, 'error');
      }
    });
  });
}

// ── Audit log panel ──
//
// Unlike the other panels this one is SERVER-paginated (the log can grow to
// many thousands of rows), so filtering and paging hit the API instead of
// filtering rendered DOM. State lives at module scope so switching tabs away
// and back keeps the current page/filters.

const AUDIT_PAGE_SIZE = 100;
let auditOffset = 0;
let auditTotal = 0;
let auditAction = '';
let auditQuery = '';

// action key → Chinese label. Keep in sync with src/audit.rs (`actions`).
const AUDIT_ACTIONS = [
  ['login', '登录'],
  ['logout', '注销'],
  ['mkdir', '新建文件夹'],
  ['rename', '重命名'],
  ['move', '移动'],
  ['delete', '删除'],
  ['file.save', '在线保存'],
  ['file.create', '新建文件'],
  ['token.read', '发起下载'],
  ['token.write', '发起上传'],
  ['group.create', '创建群组'],
  ['group.update', '编辑群组'],
  ['group.delete', '删除群组'],
  ['group.member.add', '添加成员'],
  ['group.member.remove', '移除成员'],
  ['acl.set', '设置权限'],
  ['acl.remove', '移除权限'],
  ['session.revoke', '强制下线'],
  ['trash.restore', '恢复回收站'],
  ['trash.delete', '删除回收站项'],
  ['trash.empty', '清空回收站'],
  ['maintenance.cleanup', '系统清理'],
  ['share.create', '创建分享'],
  ['share.delete', '取消分享'],
  ['audit.clear', '清空审计日志'],
];

function auditActionLabel(action) {
  const found = AUDIT_ACTIONS.find(([key]) => key === action);
  return found ? found[1] : action;
}

// Destructive events get a red badge so they stand out when scanning.
const AUDIT_DANGER = new Set(['delete', 'acl.remove', 'group.delete', 'session.revoke', 'trash.delete', 'trash.empty', 'audit.clear']);

function csvCell(v) {
  const s = v == null ? '' : String(v);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function exportAuditCsv() {
  const btn = document.getElementById('audit-export');
  if (btn) btn.disabled = true;
  try {
    const data = await API.getAudit({
      limit: 500,
      offset: 0,
      action: auditAction || undefined,
      q: auditQuery || undefined,
    });
    const header = ['时间', '用户', '操作代码', '操作名称', '路径', '详情'];
    const lines = [header.map(csvCell).join(',')];
    (data.entries || []).forEach((e) => {
      lines.push([
        e.ts,
        e.username,
        e.action,
        auditActionLabel(e.action),
        e.path || '',
        e.detail || '',
      ].map(csvCell).join(','));
    });
    const csv = '\uFEFF' + lines.join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = `oneshare-audit-${ymd}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已导出 ${(data.entries || []).length} 条记录`, 'success');
  } catch (e) {
    showToast('导出失败: ' + e.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function renderAuditPanel() {
  const data = await API.getAudit({
    limit: AUDIT_PAGE_SIZE,
    offset: auditOffset,
    action: auditAction || undefined,
    q: auditQuery || undefined,
  });
  auditTotal = data.total;
  setTabCount('audit', auditTotal);

  const rows = data.entries.map((e) => {
    const danger = AUDIT_DANGER.has(e.action);
    return `<div class="admin-tr audit-tr">
      <span class="audit-ts">${escapeHtml(e.ts)}</span>
      <span class="audit-user">${escapeHtml(e.username)}</span>
      <span><span class="audit-action${danger ? ' audit-action-danger' : ''}">${escapeHtml(auditActionLabel(e.action))}</span></span>
      <span class="audit-path" title="${escapeHtml(e.path)}">${escapeHtml(e.path || '')}</span>
      <span class="audit-detail">${escapeHtml(e.detail || '')}</span>
    </div>`;
  }).join('');

  const options = AUDIT_ACTIONS.map(([key, label]) =>
    `<option value="${key}"${key === auditAction ? ' selected' : ''}>${label}</option>`).join('');
  const totalPages = Math.max(1, Math.ceil(auditTotal / AUDIT_PAGE_SIZE));
  const curPage = Math.min(totalPages, Math.floor(auditOffset / AUDIT_PAGE_SIZE) + 1);
  const to = Math.min(auditOffset + AUDIT_PAGE_SIZE, auditTotal);

  return `
    <div class="admin-toolbar">
      <select id="audit-action" class="admin-search">
        <option value="">全部操作</option>
        ${options}
      </select>
      <input type="text" id="audit-search" class="admin-search" placeholder="搜索用户/路径/详情…" value="${escapeHtml(auditQuery)}">
      <div class="admin-actions">
        <button type="button" class="btn btn-sm" id="audit-refresh">${iconSvg('refresh-cw')}<span>刷新</span></button>
        <button type="button" class="btn btn-sm" id="audit-export" title="导出当前筛选结果（最多 500 条）">${iconSvg('download')}<span>导出 CSV</span></button>
        <button type="button" class="btn btn-sm btn-danger" id="audit-clear" title="永久删除全部日志">${iconSvg('trash-2')}<span>清空</span></button>
      </div>
    </div>

    <div class="admin-table" id="audit-table">
      <div class="admin-th audit-th"><span>时间</span><span>用户</span><span>操作</span><span>路径</span><span>详情</span></div>
      <div id="audit-rows">${rows || '<div class="admin-empty">暂无日志</div>'}</div>
    </div>

    <div class="admin-toolbar audit-pager">
      <div class="admin-actions">
        <button type="button" class="btn btn-sm" id="audit-first"${auditOffset === 0 ? ' disabled' : ''}>首页</button>
        <button type="button" class="btn btn-sm" id="audit-prev"${auditOffset === 0 ? ' disabled' : ''}>上一页</button>
        <button type="button" class="btn btn-sm" id="audit-next"${to >= auditTotal ? ' disabled' : ''}>下一页</button>
        <button type="button" class="btn btn-sm" id="audit-last"${to >= auditTotal ? ' disabled' : ''}>末页</button>
      </div>
      <span class="admin-count">第 ${curPage} / ${totalPages} 页 · 共 ${auditTotal} 条</span>
    </div>`;
}

function wireAuditEvents() {
  const searchInput = document.getElementById('audit-search');
  if (auditSearchRestore && searchInput) {
    searchInput.focus();
    const { start, end } = auditSearchRestore;
    try { searchInput.setSelectionRange(start, end); } catch (e) { /* noop */ }
  }

  // Apply filters (action select + search box) from the start of the log.
  const applyFilters = (preserveFocus = false) => {
    clearTimeout(auditSearchTimer);
    auditAction = document.getElementById('audit-action')?.value || '';
    auditQuery = (document.getElementById('audit-search')?.value || '').trim();
    auditOffset = 0;
    if (preserveFocus && searchInput && document.activeElement === searchInput) {
      auditSearchRestore = {
        start: searchInput.selectionStart ?? searchInput.value.length,
        end: searchInput.selectionEnd ?? searchInput.value.length,
      };
    } else {
      auditSearchRestore = null;
    }
    loadAdminPanel('audit', { preserveAuditFocus: preserveFocus });
  };
  document.getElementById('audit-action')?.addEventListener('change', () => applyFilters(false));
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyFilters(true);
  });
  searchInput?.addEventListener('input', () => {
    clearTimeout(auditSearchTimer);
    auditSearchTimer = setTimeout(() => applyFilters(true), 350);
  });

  document.getElementById('audit-refresh')?.addEventListener('click', () => loadAdminPanel('audit'));
  document.getElementById('audit-export')?.addEventListener('click', () => exportAuditCsv());

  document.getElementById('audit-first')?.addEventListener('click', () => {
    if (auditOffset > 0) {
      clearTimeout(auditSearchTimer);
      auditSearchRestore = null;
      auditOffset = 0;
      loadAdminPanel('audit');
    }
  });
  document.getElementById('audit-prev')?.addEventListener('click', () => {
    if (auditOffset > 0) {
      clearTimeout(auditSearchTimer);
      auditSearchRestore = null;
      auditOffset = Math.max(0, auditOffset - AUDIT_PAGE_SIZE);
      loadAdminPanel('audit');
    }
  });
  document.getElementById('audit-next')?.addEventListener('click', () => {
    if (auditOffset + AUDIT_PAGE_SIZE < auditTotal) {
      clearTimeout(auditSearchTimer);
      auditSearchRestore = null;
      auditOffset += AUDIT_PAGE_SIZE;
      loadAdminPanel('audit');
    }
  });
  document.getElementById('audit-last')?.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(auditTotal / AUDIT_PAGE_SIZE));
    const lastOffset = (totalPages - 1) * AUDIT_PAGE_SIZE;
    if (auditOffset < lastOffset) {
      clearTimeout(auditSearchTimer);
      auditSearchRestore = null;
      auditOffset = lastOffset;
      loadAdminPanel('audit');
    }
  });

  document.getElementById('audit-clear')?.addEventListener('click', () => {
    confirmDialog('清空审计日志', `将永久删除全部 ${auditTotal} 条审计日志，且不可恢复。确定继续？`, async () => {
      await API.clearAudit();
      showToast('审计日志已清空', 'success');
      auditOffset = 0;
      loadAdminPanel('audit');
    });
  });
}
