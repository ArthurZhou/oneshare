// File Explorer state
//
// Paths in this file are DISPLAY paths: for non-admin users they are VIRTUAL
// (the web root is a Samba-style share root listing ACL-configured dirs, and
// real filesystem paths never reach the browser); for admins they are the real
// paths of the actual tree. In both cases `entry.path` is used uniformly for
// navigation AND file operations — the backend resolves it internally.
let currentPath = '';        // current directory path ('' = root)
let currentWritable = false; // whether the current directory allows writes
let selectedFile = null;
let currentFilesData = null;
let currentSort = { field: 'name', dir: 'asc' };
// Monotonic counter shared by loadFiles() and openFileDetail() so a slower
// earlier request can never overwrite a newer navigation.
let navSeq = 0;

// View, scroll & keyboard focus state
let currentView = 'list';
let currentFilePath = null;
let listRenderedPath = null;
let focusedRowIndex = -1;
let editorDirty = false;
let activeFilter = '';
let searchMode = false;
let searchQuery = '';
const scrollPositions = new Map();

function isTrashEnabled() {
  return Boolean(window.ONESHARE_TRASH && window.ONESHARE_TRASH.enabled);
}

function formatRemaining(expiresAt) {
  if (!expiresAt) return '永久有效';
  const m = String(expiresAt).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return `至 ${expiresAt}`;
  const target = new Date(
    parseInt(m[1], 10),
    parseInt(m[2], 10) - 1,
    parseInt(m[3], 10),
    parseInt(m[4], 10),
    parseInt(m[5], 10),
    parseInt(m[6] || '0', 10)
  );
  const diffMs = target.getTime() - Date.now();
  if (!Number.isFinite(diffMs)) return `至 ${expiresAt}`;
  if (diffMs <= 0) return '已过期';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '即将过期';
  if (mins < 60) return `剩 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `剩 ${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `剩 ${days} 天`;
}

function confirmLeaveDirtyEditor(onProceed) {
  if (!editorDirty) {
    onProceed();
    return;
  }
  showModal(
    '未保存的更改',
    '<p class="confirm-msg">当前文件有未保存的编辑内容，确定离开并放弃更改吗？</p>',
    () => {
      editorDirty = false;
      hideModal();
      onProceed();
    },
    { okText: '放弃更改', danger: true }
  );
}

window.addEventListener('beforeunload', (e) => {
  if (editorDirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ── Multi-select（多选）──
// path → { path, name, isDir } of every currently selected entry. Selection
// is per-directory: navigating always clears it (the entries no longer exist
// in the new listing). Toggled via the row checkboxes, Ctrl/Cmd+click, or
// Shift+click for a range; the floating bar offers batch download/delete.
let selectedPaths = new Map();
let lastCheckIndex = -1; // last checkbox index, for Shift+click ranges

// ── Address-bar (hash) routing ──
// `#/public2/sub` drives navigation; the fragment is independent of the
// configured URL prefix, so back/forward and deep links work anywhere.
let suppressHash = false;

function getPathFromHash() {
  const h = window.location.hash || '';
  if (!h.startsWith('#/')) return '';
  const raw = h.slice(2);
  if (!raw) return '';
  try {
    return decodeURIComponent(raw).replace(/^\/+/, '');
  } catch {
    return '';
  }
}

function setHashForPath(path) {
  const target = path ? '#/' + encodeURIComponent(path) : '#/';
  if (window.location.hash !== target) {
    suppressHash = true;
    window.location.hash = target;
  }
}

function setHashForFile(path) {
  const target = '#file/' + encodeURIComponent(path);
  if (window.location.hash !== target) {
    suppressHash = true;
    window.location.hash = target;
  }
}

// Route the current hash: `#file/<path>` opens the file PAGE (the same
// content the click used to show in a modal, now as a full page like a
// folder view); `#/<dir>` loads the directory listing.
function routeFromHash() {
  const h = window.location.hash || '';
  if (h.startsWith('#file/')) {
    try {
      openFileDetail({ path: decodeURIComponent(h.slice(6)) }, true);
      return;
    } catch (err) { /* malformed path → fall through to the listing */ }
  }
  loadFiles(getPathFromHash(), { restoreScroll: true });
}

// User-driven navigation: update the address bar and load.
function navigate(path, opts = {}) {
  confirmLeaveDirtyEditor(() => {
    if (currentView === 'list') {
      scrollPositions.set(currentPath, window.scrollY);
    }
    setHashForPath(path);
    loadFiles(path, opts);
  });
}

window.addEventListener('hashchange', () => {
  if (suppressHash) {
    suppressHash = false;
    return;
  }
  routeFromHash();
});

window.addEventListener('pagehide', () => teardownMediaPreviews());

// Explicitly stop and detach any active <video>/<audio> previews before
// replacing the DOM: merely dropping an HTMLMediaElement via `innerHTML = ...`
// leaves its HTTP Range stream alive in the browser until GC, which consumes
// bandwidth and can exhaust the HTTP/1.1 per-origin connection pool (causing
// subsequent `API.listFiles` requests on return to stall on "加载中...").
function teardownMediaPreviews(root = document.getElementById('file-list')) {
  if (!root) return;
  root.querySelectorAll('video, audio').forEach(media => {
    try { media.pause(); } catch (e) { /* noop */ }
    media.removeAttribute('src');
    media.querySelectorAll('source').forEach(s => s.removeAttribute('src'));
    try { media.load(); } catch (e) { /* noop */ }
  });
}

function setFileListHtml(el, html) {
  teardownMediaPreviews(el);
  el.innerHTML = html;
}

async function loadFiles(path, opts = {}) {
  const seq = ++navSeq;
  const targetPath = path || '';
  if (currentView === 'list' && listRenderedPath !== null && listRenderedPath !== targetPath) {
    scrollPositions.set(listRenderedPath, window.scrollY);
  }
  currentPath = targetPath;
  currentView = 'list';
  currentFilePath = null;
  editorDirty = false;
  focusedRowIndex = -1;
  activeFilter = '';
  searchMode = false;
  searchQuery = '';
  const filterInput = document.getElementById('file-filter');
  if (filterInput) filterInput.value = '';
  const filterClear = document.getElementById('file-filter-clear');
  if (filterClear) filterClear.style.display = 'none';
  // Navigation always clears the stale row selection: the highlighted file
  // no longer exists in this listing (and the selectedFile was only valid in
  // the previous directory). Context-menu selection (openContextMenuAt) does
  // not navigate, so it is unaffected.
  selectedFile = null;
  // Multi-select is per-directory too: a fresh listing starts unselected.
  selectedPaths.clear();
  lastCheckIndex = -1;
  updateSelectionBar();
  const el = document.getElementById('file-list');
  const refreshBtn = document.getElementById('btn-refresh');
  const hasContent = !!el.querySelector('.file-row, .empty, .file-view');
  const isSameDir = listRenderedPath === targetPath && !!el.querySelector('.file-row, .empty');
  const restoreScrollY = isSameDir
    ? window.scrollY
    : (opts.restoreScroll ? (scrollPositions.get(targetPath) || 0) : 0);

  if (refreshBtn) refreshBtn.classList.add('is-spinning');
  let loadingTimer = null;
  if (hasContent) {
    el.classList.add('is-loading');
    loadingTimer = setTimeout(() => {
      if (seq === navSeq) {
        setFileListHtml(el, `<div class="loading">${iconSvg('refresh-cw', 'spin')}<span>加载中...</span></div>`);
      }
    }, 180);
  } else {
    setFileListHtml(el, `<div class="loading">${iconSvg('refresh-cw', 'spin')}<span>加载中...</span></div>`);
  }
  const summaryEl = document.getElementById('list-summary');
  if (summaryEl && !hasContent) summaryEl.textContent = '';

  const finishLoading = () => {
    if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
    el.classList.remove('is-loading');
    if (refreshBtn) refreshBtn.classList.remove('is-spinning');
  };

  try {
    const data = await API.listFiles(currentPath);
    if (seq !== navSeq) return;
    finishLoading();
    currentWritable = !!data.writable;
    // Single-file share: the link IS the file — open its page directly so
    // the receiver lands on the preview/download view.
    if (SHARE && !currentPath && data.entries.length === 1 && !data.entries[0].is_dir) {
      openFileDetail({ path: data.entries[0].path }, true);
      return;
    }
    listRenderedPath = targetPath;
    renderFiles(data);
    updatePathNav(data);
    updateToolbar();
    updateSelectionBar();
    requestAnimationFrame(() => window.scrollTo(0, restoreScrollY));
  } catch (e) {
    if (seq !== navSeq) return;
    finishLoading();
    // The requested directory no longer exists (deleted, moved, or an
    // unknown/deep-link hash): fall back to the root instead of showing a
    // dead-end error, unless we are already at the root (avoid a loop).
    if (e && e.status === 404 && currentPath) {
      navigate('');
      return;
    }
    listRenderedPath = null;
    if (summaryEl) summaryEl.textContent = '';
    setFileListHtml(el, `
      <div class="empty empty-error">
        <div class="empty-icon">${iconSvg('alert-circle')}</div>
        <div class="empty-title">加载失败</div>
        <div class="empty-sub">${escapeHtml(e.message)}</div>
        <button class="btn btn-sm" id="btn-retry-load">${iconSvg('refresh-cw')}<span>重试</span></button>
      </div>`);
    document.getElementById('btn-retry-load')?.addEventListener('click', () => loadFiles(currentPath));
    // Don't keep stale state (e.g. after a 404 on an unknown hash) that could
    // wrongly enable upload/mkdir buttons.
    currentWritable = false;
    updateToolbar();
  }
}

// Uploads/mkdir only make sense inside a writable real directory (the share
// root and read-only shares have no write target).
function updateToolbar() {
  // At the real root (admin/root ACL) currentWritable is true so uploads are
  // allowed; at the virtual share root it is false so they are disabled.
  const canWrite = currentWritable && currentView !== 'file';
  ['btn-upload', 'btn-upload-folder', 'btn-mkdir', 'btn-new-file'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = !canWrite;
  });
  const permBadge = document.getElementById('dir-perm-badge');
  if (permBadge) {
    const showReadOnly = currentView === 'list'
      && !currentWritable
      && currentFilesData
      && !currentFilesData.is_share_root
      && !SHARE;
    if (showReadOnly) {
      permBadge.innerHTML = `${iconSvg('lock')}<span>只读</span>`;
      permBadge.style.display = 'inline-flex';
    } else {
      permBadge.style.display = 'none';
    }
  }
}

function updatePathNav(data) {
  const nav = document.getElementById('path-nav');
  const parts = data.current_path.split('/').filter(Boolean);
  let html = '<a href="#" data-path="">' + iconSvg('home') + ' 主页</a>';
  if (parts.length > 0) html += '<span class="sep">/</span>';
  let cumulative = '';
  parts.forEach((p, i) => {
    cumulative += (i > 0 ? '/' : '') + p;
    if (i === parts.length - 1) {
      html += `<span class="cur">${escapeHtml(p)}</span>`;
    } else {
      html += `<a href="#" data-path="${escapeHtml(cumulative)}">${escapeHtml(p)}</a><span class="sep">/</span>`;
    }
  });
  nav.innerHTML = html;

  // Wire up nav links
  nav.querySelectorAll('a').forEach(a => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(a.dataset.path);
    });
  });
}

function getSortValue(entry, field) {
  if (field === 'size') return entry.is_dir ? 0 : Number(entry.size || 0);
  if (field === 'mtime') {
    const ms = new Date(entry.modified || 0).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  return (entry.name || '').toLowerCase();
}

function compareEntries(a, b, field, dir = 'asc') {
  const dirCmp = Number(Boolean(b.is_dir)) - Number(Boolean(a.is_dir));
  if (dirCmp !== 0) return dirCmp;
  const av = getSortValue(a, field);
  const bv = getSortValue(b, field);
  let cmp = 0;
  if (field === 'name') {
    cmp = String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
  } else {
    if (av < bv) cmp = -1;
    else if (av > bv) cmp = 1;
    if (cmp === 0) {
      return String(a.name || '').toLowerCase().localeCompare(String(b.name || '').toLowerCase(), undefined, { numeric: true, sensitivity: 'base' });
    }
  }
  return dir === 'asc' ? cmp : -cmp;
}

function updateSortIndicators() {
  document.querySelectorAll('.file-header-cell[data-sort]').forEach(cell => {
    const active = cell.dataset.sort === currentSort.field;
    const indicator = cell.querySelector('.sort-indicator');
    if (indicator) {
      indicator.innerHTML = active ? iconSvg(currentSort.dir === 'asc' ? 'chevron-up' : 'chevron-down') : '';
    }
    cell.classList.toggle('active', active);
    cell.setAttribute('aria-sort', active ? (currentSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  });
}

function toggleSort(field) {
  if (currentSort.field === field) {
    currentSort.dir = currentSort.dir === 'asc' ? 'desc' : 'asc';
  } else {
    currentSort.field = field;
    currentSort.dir = 'asc';
  }
  if (searchMode && currentSearchData) {
    renderSearchResults(currentSearchData);
  } else if (currentFilesData) {
    renderFiles(currentFilesData);
    if (activeFilter) applyFileFilter(activeFilter);
  }
}

let currentSearchData = null;

function entrySubpath(entry, basePath) {
  const full = String(entry.path || '');
  const base = String(basePath || '').replace(/^\/+|\/+$/g, '');
  let rel = full;
  if (base && rel.startsWith(base + '/')) rel = rel.slice(base.length + 1);
  const name = String(entry.name || '');
  if (rel === name) return '';
  if (rel.endsWith('/' + name)) return rel.slice(0, rel.length - name.length - 1);
  const idx = rel.lastIndexOf('/');
  return idx > 0 ? rel.slice(0, idx) : '';
}

function wireFileListRows(el, opts = {}) {
  el.querySelectorAll('.file-header-cell[data-sort]').forEach(cell => {
    cell.style.cursor = 'pointer';
    cell.addEventListener('click', () => {
      toggleSort(cell.dataset.sort);
    });
    cell.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSort(cell.dataset.sort);
      }
    });
  });

  // Wire up the selection checkboxes (select-all in the header, per-row
  // checkboxes; Shift+click extends from the last touched checkbox).
  const checkAll = document.getElementById('check-all');
  if (checkAll) checkAll.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSelectAll();
  });
  el.querySelectorAll('[data-check]').forEach(c => {
    c.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = c.closest('.file-row');
      const idx = parseInt(row.dataset.idx, 10);
      if (e.shiftKey && lastCheckIndex >= 0) {
        selectRange(lastCheckIndex, idx);
      } else {
        toggleRowSelection(row);
      }
      lastCheckIndex = idx;
    });
  });

  // Wire up click events. Ctrl/Cmd+click toggles multi-selection instead of
  // opening/navigating; plain clicks keep their original behavior.
  el.querySelectorAll('.file-row.dir').forEach(row => {
    row.addEventListener('click', (e) => {
      if (rowClickSelect(row, e)) return;
      navigate(row.dataset.path);
    });
  });

  // Clicking a file opens its detail view (inline preview for images /
  // media / text, online editing for writable text files).
  el.querySelectorAll('.file-row:not(.dir):not(.header)').forEach(row => {
    row.addEventListener('click', (e) => {
      if (rowClickSelect(row, e)) return;
      openFileDetail({ path: row.dataset.path, name: row.dataset.name });
    });
  });

  // Wire up download buttons (files download directly, folders download as a tree/ZIP)
  el.querySelectorAll('[data-action="download"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.file-row');
      if (row.dataset.isDir === 'true') {
        downloadFolder(row.dataset.path, row.dataset.name);
      } else {
        // `data-size` lets the fallback guard run without a server probe.
        downloadFile(row.dataset.path, row.dataset.name, Number(row.dataset.size));
      }
    });
  });

  // Wire up row overflow buttons ("more-horizontal") to open the context menu.
  el.querySelectorAll('[data-action="more"]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = btn.closest('.file-row');
      const r = btn.getBoundingClientRect();
      openContextMenuAt(r.right, r.bottom + 4, row, true);
    });
  });

  // Wire up context menu: right-click on desktop; on touch, a long-press
  // either lifts the row to drag it or opens the menu (attachRowTouch).
  el.querySelectorAll('.file-row').forEach(row => {
    if (row.classList.contains('header')) return;
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenuAt(e.clientX, e.clientY, row);
    });
    attachRowTouch(row);
  });

  // Wire up drag-to-move: rows are directly draggable when writable (no
  // hold delay on desktop). Pointerdown on interactive controls blocks
  // accidental drag initiation. Share visitors are read-only, so skip.
  if (!SHARE && !opts.disableDrag) {
    el.querySelectorAll('.file-row').forEach(row => {
      if (row.classList.contains('header')) return;
      if (currentWritable) {
        row.setAttribute('draggable', 'true');
      } else {
        row.removeAttribute('draggable');
      }
      row.addEventListener('pointerdown', (e) => {
        if (e.target.closest('[data-action], .file-check')) {
          dragBlockedByControl = true;
        } else {
          dragBlockedByControl = false;
        }
      });
      row.addEventListener('pointerup', () => { dragBlockedByControl = false; });
      row.addEventListener('pointercancel', () => { dragBlockedByControl = false; });
      row.addEventListener('dragstart', (e) => {
        if (dragBlockedByControl || !currentWritable) {
          dragBlockedByControl = false;
          e.preventDefault();
          return;
        }
        dragSource = { path: row.dataset.path, name: row.dataset.name, isDir: row.dataset.isDir === 'true' };
        dragPayload = selectedPaths.has(dragSource.path) && selectedPaths.size > 1
          ? [...selectedPaths.values()]
          : [dragSource];
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          try {
            e.dataTransfer.setData('application/x-oneshare-move', row.dataset.path);
            e.dataTransfer.setData('text/plain', row.dataset.name);
          } catch (err) { /* some browsers restrict setData during dragstart */ }
          const ghost = document.createElement('div');
          ghost.className = 'drag-ghost';
          ghost.style.left = '-9999px';
          ghost.style.top = '-9999px';
          ghost.textContent = dragPayload.length > 1
            ? `移动 ${dragPayload.length} 项`
            : `移动 ${dragSource.name}`;
          document.body.appendChild(ghost);
          try { e.dataTransfer.setDragImage(ghost, 14, 14); } catch (err) { /* noop */ }
          requestAnimationFrame(() => ghost.remove());
        }
        // Multi-select aware: dragging one row of a multi-selection moves ALL
        // selected entries — give them the dragging visual too.
        if (selectedPaths.has(dragSource.path) && selectedPaths.size > 1) {
          document.querySelectorAll('#file-list .file-row').forEach(r => {
            if (selectedPaths.has(r.dataset.path)) r.classList.add('dragging');
          });
        } else {
          row.classList.add('dragging');
        }
      });
      row.addEventListener('dragend', () => {
        dragSource = null;
        dragPayload = [];
        dragBlockedByControl = false;
        document.querySelectorAll('#file-list .file-row.dragging').forEach(r => r.classList.remove('dragging'));
        clearDropTargets();
        clearAutoEnter();
      });
    });
  }

  // Keep check-all icon in sync when re-rendering (e.g. after toggleSort).
  renderSelectionState();
  applyFocusedRow();
}

function buildTableHtml(entries, opts = {}) {
  const sortAttr = (field) => currentSort.field === field
    ? (currentSort.dir === 'asc' ? 'ascending' : 'descending')
    : 'none';

  let html = `
    <div class="file-row header">
      <div class="file-check" id="check-all" title="全选 / 取消全选">${iconSvg('square')}</div>
      <div class="file-icon"></div>
      <div class="file-header-cell file-name" data-sort="name" tabindex="0" role="button" aria-sort="${sortAttr('name')}">名称 <span class="sort-indicator">${currentSort.field === 'name' ? iconSvg(currentSort.dir === 'asc' ? 'chevron-up' : 'chevron-down') : ''}</span></div>
      <div class="file-header-cell file-size" data-sort="size" tabindex="0" role="button" aria-sort="${sortAttr('size')}">大小 <span class="sort-indicator">${currentSort.field === 'size' ? iconSvg(currentSort.dir === 'asc' ? 'chevron-up' : 'chevron-down') : ''}</span></div>
      <div class="file-header-cell file-mtime" data-sort="mtime" tabindex="0" role="button" aria-sort="${sortAttr('mtime')}">修改时间 <span class="sort-indicator">${currentSort.field === 'mtime' ? iconSvg(currentSort.dir === 'asc' ? 'chevron-up' : 'chevron-down') : ''}</span></div>
      <div class="file-actions"></div>
    </div>`;

  entries.forEach((entry, idx) => {
    const icon = entry.is_dir ? iconSvg('folder') : fileIcon(entry.name);
    const sizeStr = entry.is_dir ? '' : formatSize(entry.size);
    const cls = entry.is_dir ? 'file-row dir' : 'file-row';
    const sel = selectedPaths.has(entry.path);
    const sub = opts.showSubpath ? entrySubpath(entry, opts.basePath) : '';
    const nameHtml = sub
      ? `${escapeHtml(entry.name)} <span class="file-subpath">${escapeHtml(sub)}</span>`
      : escapeHtml(entry.name);
    html += `
      <div class="${cls}${sel ? ' selected' : ''}" data-path="${escapeHtml(entry.path)}" data-name="${escapeHtml(entry.name)}" data-is-dir="${entry.is_dir}" data-size="${entry.is_dir ? '' : entry.size}" data-idx="${idx}">
        <div class="file-check" data-check title="选择">${iconSvg(sel ? 'check-square' : 'square')}</div>
        <div class="file-icon">${icon}</div>
        <div class="file-name" title="${escapeHtml(entry.path || entry.name)}">${nameHtml}</div>
        <div class="file-size">${sizeStr}</div>
        <div class="file-mtime">${escapeHtml(entry.modified)}</div>
        <div class="file-actions">
          <button class="btn btn-sm btn-icon" data-action="download" title="${entry.is_dir ? '下载文件夹' : '下载'}" aria-label="${entry.is_dir ? '下载文件夹' : '下载'}">${iconSvg('download')}</button>
          ${SHARE ? '' : `<button class="btn btn-sm btn-icon" data-action="more" title="更多操作" aria-label="更多操作">${iconSvg('more-horizontal')}</button>`}
        </div>
      </div>`;
  });

  return html;
}

function renderFiles(data) {
  currentFilesData = data;
  currentSearchData = null;
  const el = document.getElementById('file-list');
  const entries = [...(data.entries || [])].sort((a, b) =>
    compareEntries(a, b, currentSort.field, currentSort.dir)
  );

  const summaryEl = document.getElementById('list-summary');
  if (summaryEl) {
    summaryEl.textContent = entries.length > 0 ? `${entries.length} 项` : '';
  }

  if (entries.length === 0) {
    if (data.is_share_root) {
      setFileListHtml(el, `
        <div class="empty">
          <div class="empty-icon">${iconSvg('lock')}</div>
          <div class="empty-title">没有共享文件夹</div>
          <div class="empty-sub">请要求管理员为您授予访问权限</div>
        </div>`);
    } else {
      setFileListHtml(el, `
        <div class="empty">
          <div class="empty-icon">${iconSvg('folder')}</div>
          <div class="empty-title">此文件夹为空</div>
          ${currentWritable && !SHARE ? '<div class="empty-sub">拖动文件到此处或点击上方按钮上传</div>' : ''}
        </div>`);
    }
    return;
  }

  setFileListHtml(el, buildTableHtml(entries));
  updateSortIndicators();
  wireFileListRows(el);
}

function renderSearchResults(res) {
  currentSearchData = res;
  const el = document.getElementById('file-list');
  const entries = [...(res.entries || [])].sort((a, b) =>
    compareEntries(a, b, currentSort.field, currentSort.dir)
  );
  const count = entries.length;
  const truncNote = res.truncated ? ` · 已截断（仅显示前 ${count} 项）` : '';
  const banner = `
    <div class="search-banner">
      <div class="search-banner-text">
        ${iconSvg('search')}
        <span>搜索 "<strong>${escapeHtml(res.query)}</strong>" · 找到 ${count} 项（含子目录）${escapeHtml(truncNote)}</span>
      </div>
      <button type="button" class="btn btn-sm" id="btn-exit-search">${iconSvg('x')}<span>退出搜索</span></button>
    </div>`;

  const summaryEl = document.getElementById('list-summary');
  if (summaryEl) summaryEl.textContent = `${count} 项`;

  if (count === 0) {
    setFileListHtml(el, `${banner}
      <div class="empty">
        <div class="empty-icon">${iconSvg('search')}</div>
        <div class="empty-title">未找到匹配项</div>
        <div class="empty-sub">尝试换一个关键词，或退出搜索浏览当前目录</div>
      </div>`);
  } else {
    setFileListHtml(el, banner + buildTableHtml(entries, { showSubpath: true, basePath: res.base_path || currentPath }));
    updateSortIndicators();
    wireFileListRows(el, { disableDrag: true });
  }
  document.getElementById('btn-exit-search')?.addEventListener('click', () => exitSearchMode());
}

function applyFileFilter(q) {
  const raw = String(q || '');
  activeFilter = raw;
  const clearBtn = document.getElementById('file-filter-clear');
  if (clearBtn) clearBtn.style.display = (raw || searchMode) ? '' : 'none';
  if (currentView !== 'list' || searchMode) return;

  const ql = raw.trim().toLowerCase();
  const el = document.getElementById('file-list');
  if (!el) return;
  const rows = [...el.querySelectorAll('.file-row:not(.header)')];
  const total = rows.length;
  let shown = 0;
  rows.forEach(row => {
    const match = !ql || String(row.dataset.name || '').toLowerCase().includes(ql);
    row.style.display = match ? '' : 'none';
    if (match) shown++;
  });

  const summaryEl = document.getElementById('list-summary');
  if (summaryEl) {
    if (total === 0) summaryEl.textContent = '';
    else summaryEl.textContent = ql ? `显示 ${shown} / ${total} 项` : `${total} 项`;
  }

  let emptyEl = el.querySelector('.filter-empty');
  if (ql && total > 0 && shown === 0) {
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'filter-empty';
      el.appendChild(emptyEl);
    }
    const trimmed = raw.trim();
    emptyEl.innerHTML = `
      <div>当前目录无匹配项</div>
      <button type="button" class="btn btn-sm" id="btn-filter-deep">${iconSvg('search')}<span>在子目录中搜索 "${escapeHtml(trimmed)}"</span></button>`;
    emptyEl.style.display = '';
    emptyEl.querySelector('#btn-filter-deep')?.addEventListener('click', () => runDeepSearch(trimmed));
  } else if (emptyEl) {
    emptyEl.remove();
  }
}

async function runDeepSearch(rawQ) {
  const input = document.getElementById('file-filter');
  const q = String(rawQ != null ? rawQ : (input ? input.value : '')).trim();
  if (!q) {
    exitSearchMode();
    return;
  }
  const doSearch = async () => {
    const seq = ++navSeq;
    const el = document.getElementById('file-list');
    const refreshBtn = document.getElementById('btn-refresh');
    if (refreshBtn) refreshBtn.classList.add('is-spinning');
    if (el) el.classList.add('is-loading');
    let loadingTimer = setTimeout(() => {
      if (seq === navSeq && el) {
        setFileListHtml(el, `<div class="loading">${iconSvg('refresh-cw', 'spin')}<span>搜索中...</span></div>`);
      }
    }, 180);

    const finishLoading = () => {
      if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
      if (el) el.classList.remove('is-loading');
      if (refreshBtn) refreshBtn.classList.remove('is-spinning');
    };

    try {
      const res = await API.searchFiles(currentPath, q, 100);
      if (seq !== navSeq) return;
      finishLoading();
      currentView = 'list';
      currentFilePath = null;
      editorDirty = false;
      searchMode = true;
      searchQuery = q;
      activeFilter = q;
      if (input) input.value = q;
      const clearBtn = document.getElementById('file-filter-clear');
      if (clearBtn) clearBtn.style.display = '';
      clearSelection();
      focusedRowIndex = -1;
      updateToolbar();
      renderSearchResults(res);
    } catch (e) {
      if (seq !== navSeq) return;
      finishLoading();
      showToast('搜索失败: ' + e.message, 'error');
    }
  };

  if (currentView === 'file') {
    confirmLeaveDirtyEditor(doSearch);
  } else {
    await doSearch();
  }
}

function exitSearchMode() {
  const input = document.getElementById('file-filter');
  if (input) input.value = '';
  const clearBtn = document.getElementById('file-filter-clear');
  if (clearBtn) clearBtn.style.display = 'none';
  const wasSearchMode = searchMode;
  activeFilter = '';
  searchMode = false;
  searchQuery = '';
  currentSearchData = null;
  if (currentView === 'list' && currentFilesData) {
    if (wasSearchMode) {
      renderFiles(currentFilesData);
      updateToolbar();
    } else {
      applyFileFilter('');
    }
  }
}

function openContextMenuAt(x, y, row, alignRight = false) {
  selectedFile = {
    path: row.dataset.path,
    name: row.dataset.name,
    isDir: row.dataset.isDir === 'true',
    // Empty for directories (their `FileEntry.size` is not a recursive sum).
    size: row.dataset.size === '' ? undefined : Number(row.dataset.size),
  };
  showContextMenu(x, y, selectedFile, row, alignRight);
}

// ── Multi-select & keyboard focus helpers ──

// Ctrl/Cmd+click toggles selection; Shift+click selects a range.
// Returns true when the click was consumed as a selection action.
function rowClickSelect(row, e) {
  const idx = parseInt(row.dataset.idx, 10);
  if (e.ctrlKey || e.metaKey) {
    toggleRowSelection(row);
    lastCheckIndex = idx;
    return true;
  }
  if (e.shiftKey) {
    const start = lastCheckIndex >= 0 ? lastCheckIndex : 0;
    selectRange(start, idx);
    window.getSelection()?.removeAllRanges();
    lastCheckIndex = idx;
    return true;
  }
  return false;
}

function getDataRows() {
  return [...document.querySelectorAll('#file-list .file-row:not(.header)')];
}

function applyFocusedRow() {
  const rows = getDataRows();
  rows.forEach((r, i) => r.classList.toggle('kb-focus', i === focusedRowIndex));
}

function moveRowFocus(delta) {
  const rows = getDataRows();
  if (!rows.length) return;
  if (focusedRowIndex < 0) {
    focusedRowIndex = delta >= 0 ? 0 : rows.length - 1;
  } else {
    focusedRowIndex = Math.max(0, Math.min(rows.length - 1, focusedRowIndex + delta));
  }
  applyFocusedRow();
  rows[focusedRowIndex]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function getFocusedRowEntry() {
  const rows = getDataRows();
  if (focusedRowIndex < 0 || focusedRowIndex >= rows.length) return null;
  return selectionEntryFromRow(rows[focusedRowIndex]);
}

function openFocusedRow() {
  const rows = getDataRows();
  if (focusedRowIndex < 0 || focusedRowIndex >= rows.length) return;
  const row = rows[focusedRowIndex];
  if (row.dataset.isDir === 'true') {
    navigate(row.dataset.path);
  } else {
    openFileDetail({ path: row.dataset.path, name: row.dataset.name });
  }
}

function toggleFocusedRowSelection() {
  const rows = getDataRows();
  if (focusedRowIndex < 0 || focusedRowIndex >= rows.length) return;
  toggleRowSelection(rows[focusedRowIndex]);
  lastCheckIndex = parseInt(rows[focusedRowIndex].dataset.idx, 10);
}

function navigateUp() {
  if (currentView === 'file') {
    navigate(currentPath, { restoreScroll: true });
    return;
  }
  if (!currentPath) return;
  const parent = currentPath.split('/').slice(0, -1).join('/');
  navigate(parent, { restoreScroll: true });
}

function getSortedFileSiblings() {
  if (!currentFilesData || !Array.isArray(currentFilesData.entries)) return [];
  return [...currentFilesData.entries]
    .filter(e => !e.is_dir)
    .sort((a, b) => compareEntries(a, b, currentSort.field, currentSort.dir));
}

function navigateSiblingFile(delta) {
  if (currentView !== 'file' || !currentFilePath) return;
  const siblings = getSortedFileSiblings();
  if (siblings.length <= 1) return;
  const idx = siblings.findIndex(s => s.path === currentFilePath);
  if (idx < 0) return;
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= siblings.length) return;
  const target = siblings[nextIdx];
  confirmLeaveDirtyEditor(() => {
    editorDirty = false;
    openFileDetail({ path: target.path, name: target.name });
  });
}

function selectionEntryFromRow(row) {
  return {
    path: row.dataset.path,
    name: row.dataset.name,
    isDir: row.dataset.isDir === 'true',
    size: row.dataset.size === '' ? undefined : Number(row.dataset.size),
  };
}

function toggleRowSelection(row) {
  const path = row.dataset.path;
  if (selectedPaths.has(path)) {
    selectedPaths.delete(path);
  } else {
    selectedPaths.set(path, selectionEntryFromRow(row));
  }
  renderSelectionState();
  updateSelectionBar();
}

// Select every entry between two row indexes (Shift+click range).
function selectRange(a, b) {
  const rows = [...document.querySelectorAll('#file-list .file-row:not(.header)')];
  const lo = Math.min(a, b), hi = Math.max(a, b);
  rows.forEach(row => {
    const idx = parseInt(row.dataset.idx, 10);
    if (idx < lo || idx > hi) return;
    if (!selectedPaths.has(row.dataset.path)) {
      selectedPaths.set(row.dataset.path, selectionEntryFromRow(row));
    }
  });
  renderSelectionState();
  updateSelectionBar();
}

function toggleSelectAll() {
  const rows = [...document.querySelectorAll('#file-list .file-row:not(.header)')];
  const allSelected = rows.length > 0 && rows.every(r => selectedPaths.has(r.dataset.path));
  rows.forEach(row => {
    if (allSelected) {
      selectedPaths.delete(row.dataset.path);
    } else if (!selectedPaths.has(row.dataset.path)) {
      selectedPaths.set(row.dataset.path, selectionEntryFromRow(row));
    }
  });
  renderSelectionState();
  updateSelectionBar();
}

function clearSelection() {
  selectedPaths.clear();
  renderSelectionState();
  updateSelectionBar();
}

// Sync every row's checkbox/selected styling with selectedPaths.
function renderSelectionState() {
  document.querySelectorAll('#file-list .file-row:not(.header)').forEach(row => {
    const sel = selectedPaths.has(row.dataset.path);
    row.classList.toggle('selected', sel);
    const c = row.querySelector('.file-check');
    if (c) c.innerHTML = iconSvg(sel ? 'check-square' : 'square');
  });
  const rows = document.querySelectorAll('#file-list .file-row:not(.header)');
  const all = rows.length > 0 && [...rows].every(r => selectedPaths.has(r.dataset.path));
  const ca = document.getElementById('check-all');
  if (ca) ca.innerHTML = iconSvg(all ? 'check-square' : 'square');
}

// Show/hide the floating batch-action bar.
function updateSelectionBar() {
  const bar = document.getElementById('selection-bar');
  if (!bar) return;
  if (selectedPaths.size === 0) {
    bar.classList.remove('visible');
    return;
  }
  bar.classList.add('visible');
  const count = document.getElementById('selection-count');
  if (count) count.textContent = `已选择 ${selectedPaths.size} 项`;
  const delBtn = document.getElementById('sel-delete');
  if (delBtn) delBtn.disabled = !currentWritable;
  const moveBtn = document.getElementById('sel-move');
  if (moveBtn) moveBtn.disabled = !currentWritable;
  const shareBtn = document.getElementById('sel-share');
  if (shareBtn) shareBtn.disabled = !currentUser;
}

// Batch-download every selected entry as ONE transfer task: transfers run
// sequentially with combined progress, and on FS-API browsers the destination
// directory is picked ONCE for the whole batch (libfw.setBatchReuse) instead
// of one picker per item.
async function downloadSelected() {
  const items = [...selectedPaths.values()];
  if (!items.length) return;
  if (items.length === 1) {
    // Single selection keeps the plain single-task semantics.
    const it = items[0];
    if (it.isDir) downloadFolder(it.path, it.name);
    else downloadFile(it.path, it.name, it.size);
    return;
  }
  // Without the FS API each item is buffered in memory in turn, so the cap
  // applies to the BATCH, not per item — the SDK only ever sees one transfer
  // at a time and resets its budget for each of them. Sum the batch up front
  // and refuse it as a whole.
  const limit = fallbackLimit();
  if (limit > 0) {
    try {
      let total = 0;
      for (const it of items) {
        const bytes = await fallbackBytes(it.path, it.isDir ? NaN : it.size, limit - total);
        ensureFallbackFits(bytes, total);
        total += Number.isFinite(bytes) ? bytes : 0;
      }
    } catch (e) {
      showToast(e.message, 'error');
      return;
    }
  } else if (Libfw.supportsFsAccess()) {
    // Acquire the directory handle while the click's user activation is still
    // live, BEFORE any awaited API.getToken() calls inside runBatchDownloadTask.
    Libfw.setBatchReuse(true);
    try {
      await Libfw.ensureDirectoryHandle();
    } catch (e) {
      Libfw.setBatchReuse(false);
      if (e && e.name !== 'AbortError') {
        showToast('下载被拒绝: ' + (e.message || String(e)), 'error');
      }
      return;
    }
  }
  const t = { kind: 'download', name: `${items.length} 项`, total: 0, done: 0, status: 'active', error: null };
  addTransfer(t);
  t.run = () => runBatchDownloadTask(t, items);
  t.run();
}

async function runBatchDownloadTask(t, items) {
  t.status = 'active';
  t.error = null;
  t.finalizing = false;
  renderTransfers();
  // Known total starts at the sum of the file sizes; folder totals only
  // become known when their own progress events start flowing, and are added
  // to the running total then.
  let knownTotal = items.reduce((s, i) => s + (i.isDir ? 0 : (i.size || 0)), 0);
  let completed = 0; // bytes finished by earlier items
  try {
    Libfw.setBatchReuse(true);
    for (const it of items) {
      let curDone = 0;
      let dirTotalAdded = false;
      // One read token per item (the paths differ); cheap — no prompts.
      const tokenResp = await API.getToken(it.path, 'read');
      const onEvent = (ev) => {
        if (ev.type !== 'progress') return;
        curDone = ev.done || 0;
        if (it.isDir && !dirTotalAdded && ev.total > 0) {
          dirTotalAdded = true;
          knownTotal += ev.total;
        }
        updateTransfer(t.id, { done: completed + curDone, total: knownTotal });
      };
      const run = it.isDir
        ? Libfw.downloadFolder(tokenResp.token, tokenResp.path, onEvent, (id) => { t.engineId = id; })
        : Libfw.downloadFile(tokenResp.token, tokenResp.path, it.name, onEvent, (id) => { t.engineId = id; });
      await run;
      completed += curDone;
      updateTransfer(t.id, { done: completed, total: knownTotal });
    }
    updateTransfer(t.id, { status: 'done', done: knownTotal, total: knownTotal, finalizing: false });
    scheduleAutoRemoveTransfer(t.id);
  } catch (e) {
    finalizeTransferError(t, e, { done: completed, total: knownTotal });
  } finally {
    Libfw.setBatchReuse(false);
  }
}

// Batch-delete every selected entry after an explicit confirmation.
function deleteSelected() {
  const items = [...selectedPaths.values()];
  if (!items.length) return;
  const preview = items.slice(0, 8).map(i => escapeHtml(i.name)).join('、')
    + (items.length > 8 ? ` 等 ${items.length} 项` : '');
  const hasDir = items.some(i => i.isDir);
  const trash = isTrashEnabled();
  const warnMsg = trash
    ? (hasDir ? '选中的文件夹及其全部内容将移入回收站，可由管理员恢复。' : '将移入回收站，可由管理员恢复。')
    : (hasDir ? '选中的文件夹及其全部内容将永久删除且不可恢复！' : '将永久删除且不可恢复！');
  showModal('批量删除', `
    <p class="confirm-msg">确定要删除选中的 ${items.length} 项吗？</p>
    <p style="font-size:0.9em;color:var(--muted);word-break:break-all;margin-top:6px">${preview}</p>
    <p class="${trash ? 'confirm-note' : 'confirm-warn'}">${warnMsg}</p>
  `, async () => {
    let failed = 0;
    for (const it of items) {
      try {
        await API.deleteFile(it.path);
      } catch (e) {
        failed++;
      }
    }
    clearSelection();
    hideModal();
    loadFiles(currentPath);
    if (failed) showToast(`${failed} 项删除失败`, 'error');
    else showToast(trash ? `已移入回收站 (${items.length} 项)` : `已删除 ${items.length} 项`, 'success');
  }, { okText: '删除', danger: true });
}

function showContextMenu(x, y, file, anchorRow = null, alignRight = false) {
  const menu = document.getElementById('ctx-menu');
  if (!menu) return;

  // Clear previous highlight and highlight active target row(s).
  document.querySelectorAll('#file-list .file-row.ctx-active').forEach(r => r.classList.remove('ctx-active'));
  const isBatch = selectedPaths.size > 1 && selectedPaths.has(file.path);
  if (isBatch) {
    document.querySelectorAll('#file-list .file-row:not(.header)').forEach(r => {
      if (selectedPaths.has(r.dataset.path)) r.classList.add('ctx-active');
    });
  } else if (anchorRow) {
    anchorRow.classList.add('ctx-active');
  }

  const batchN = selectedPaths.size;
  const visMap = {
    download: true,
    share: !SHARE && !!currentUser,
    move: !SHARE && currentWritable,
    'calc-size': !isBatch && file.isDir,
    rename: !isBatch && !SHARE && currentWritable,
    acl: !isBatch && !SHARE && !!(currentUser && currentUser.is_admin),
    delete: !SHARE && currentWritable,
  };
  const labelMap = {
    download: isBatch ? `下载选中 (${batchN})` : '下载',
    share: isBatch ? `分享选中 (${batchN})` : '分享',
    move: isBatch ? `移动选中 (${batchN})` : '移动到...',
    'calc-size': '计算大小',
    rename: '重命名',
    acl: '访问控制',
    delete: isBatch ? `删除选中 (${batchN})` : '删除',
  };

  let visibleBeforeDanger = 0;
  menu.querySelectorAll('.ctx-item').forEach(item => {
    const action = item.dataset.action;
    const show = !!visMap[action];
    item.style.display = show ? '' : 'none';
    const labelSpan = item.querySelector('span');
    if (labelSpan && labelMap[action]) labelSpan.textContent = labelMap[action];
    if (action === 'delete') {
      item.classList.toggle('no-divider', visibleBeforeDanger === 0);
    } else if (show) {
      visibleBeforeDanger++;
    }
    item.onclick = () => {
      hideContextMenu();
      if (isBatch) {
        if (action === 'download') downloadSelected();
        else if (action === 'share') showShareModal([...selectedPaths.values()]);
        else if (action === 'move') showMoveModal([...selectedPaths.values()]);
        else if (action === 'delete') deleteSelected();
      } else {
        handleContextAction(action, file, anchorRow);
      }
    };
  });

  menu.style.display = 'block';
  // Measure & clamp inside viewport with edge flip and matching transform-origin.
  const r = menu.getBoundingClientRect();
  const pad = 8;
  let px = alignRight ? (x - r.width) : x;
  let originX = alignRight ? 'right' : 'left';
  if (px + r.width > window.innerWidth - pad) {
    px = Math.max(pad, window.innerWidth - r.width - pad);
    originX = 'right';
  }
  if (px < pad) {
    px = pad;
    originX = 'left';
  }
  let py = y;
  let originY = 'top';
  if (py + r.height > window.innerHeight - pad) {
    const flipped = y - r.height;
    if (flipped >= pad) {
      py = flipped;
      originY = 'bottom';
    } else {
      py = Math.max(pad, window.innerHeight - r.height - pad);
      originY = 'bottom';
    }
  }
  menu.style.left = px + 'px';
  menu.style.top = py + 'px';
  menu.style.transformOrigin = `${originY} ${originX}`;
  menu.style.animation = 'none';
  void menu.offsetWidth;
  menu.style.animation = '';
}

function hideContextMenu() {
  const menu = document.getElementById('ctx-menu');
  if (menu) menu.style.display = 'none';
  document.querySelectorAll('#file-list .file-row.ctx-active').forEach(r => r.classList.remove('ctx-active'));
}

// ── Touch: long-press lifts a row to drag, or opens the context menu ──
// Touchscreens have no right-click, so holding a row for ~TOUCH_LIFT_MS
// "lifts" it: if the finger then moves it becomes a drag-and-drop move (drop
// onto a folder row, a breadcrumb link, or the blank area of the current
// dir); if it lifts without moving, the context menu opens (old long-press
// behavior). Moving before the lift is treated as a scroll and cancels it.
const TOUCH_LIFT_MS = 350;
const TOUCH_LIFT_MOVE_TOLERANCE = 10; // px of travel before the lift that cancels
const TOUCH_DRAG_START_TOLERANCE = 8; // px of travel after the lift that starts a drag
// Clicks on a ROW are swallowed for this long after a touch gesture, so the
// browser's synthetic click (fired right after the finger lifts) can't
// navigate the row or dismiss the just-opened menu. Clicks on the context
// menu itself are never affected, so a tap on a menu item always works even
// if the browser happened not to emit the synthetic row click.
let suppressRowClicksUntil = 0;

function removeTouchGhost() {
  if (touchGhostEl) {
    touchGhostEl.remove();
    touchGhostEl = null;
  }
}

function positionTouchGhost(x, y) {
  if (!touchGhostEl) return;
  touchGhostEl.style.left = Math.min(window.innerWidth - 20, x + 12) + 'px';
  touchGhostEl.style.top = Math.max(8, y - 36) + 'px';
}

function attachRowTouch(row) {
  let timer = null;
  let startX = 0, startY = 0;
  let touchId = null;
  let lifted = false;   // long-press fired → the row is picked up
  let dragging = false; // finger moved after lift → it's a drag
  let lastX = 0, lastY = 0;
  let touchTarget = null;

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const cleanup = () => {
    clearTimer();
    lifted = false;
    dragging = false;
    touchId = null;
    touchTarget = null;
    row.classList.remove('dragging');
    removeTouchGhost();
  };

  row.addEventListener('touchstart', (e) => {
    // Don't hijack taps on the row's action buttons or the selection checkbox
    // (they have their own click handlers and are meant to be tapped, not
    // long-pressed).
    if (e.target.closest('[data-action], .file-check')) return;
    const t = e.touches[0];
    if (!t) return;
    cleanup();
    touchId = t.identifier;
    startX = lastX = t.clientX;
    startY = lastY = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      if (SHARE || !currentWritable) {
        // Read-only: long-press opens the context menu directly.
        if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) { /* noop */ } }
        openContextMenuAt(startX, startY, row);
        suppressRowClicksUntil = Date.now() + 800;
        cleanup();
        return;
      }
      lifted = true;
      dragSource = { path: row.dataset.path, name: row.dataset.name, isDir: row.dataset.isDir === 'true' };
      dragPayload = selectedPaths.has(dragSource.path) && selectedPaths.size > 1
        ? [...selectedPaths.values()]
        : [dragSource];
      row.classList.add('dragging');
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) { /* noop */ } }
      removeTouchGhost();
      touchGhostEl = document.createElement('div');
      touchGhostEl.className = 'touch-drag-ghost';
      touchGhostEl.textContent = dragPayload.length > 1
        ? `移动 ${dragPayload.length} 项`
        : `移动 ${dragSource.name}`;
      document.body.appendChild(touchGhostEl);
      positionTouchGhost(lastX, lastY);
    }, TOUCH_LIFT_MS);
  }, { passive: true });

  row.addEventListener('touchmove', (e) => {
    let t = null;
    for (const ct of e.touches) if (ct.identifier === touchId) t = ct;
    if (!t) return;
    lastX = t.clientX; lastY = t.clientY;
    if (!lifted) {
      // Not lifted yet: real movement means a scroll — cancel the lift.
      if (Math.abs(t.clientX - startX) > TOUCH_LIFT_MOVE_TOLERANCE ||
          Math.abs(t.clientY - startY) > TOUCH_LIFT_MOVE_TOLERANCE) {
        clearTimer();
      }
      return;
    }
    e.preventDefault();
    positionTouchGhost(lastX, lastY);
    if (!dragging) {
      if (Math.abs(t.clientX - startX) > TOUCH_DRAG_START_TOLERANCE ||
          Math.abs(t.clientY - startY) > TOUCH_DRAG_START_TOLERANCE) {
        dragging = true;
      } else {
        return; // lifted but not yet moved far enough
      }
    }
    // Track the drop target under the finger and auto-enter folders on hold.
    touchTarget = dropTargetFromPoint(lastX, lastY);
    applyTargetHighlight(touchTarget);
    armAutoEnter(touchTarget && touchTarget.kind === 'dir' ? touchTarget.path : null, touchTarget ? touchTarget.el : null);
  }, { passive: false });

  row.addEventListener('touchend', () => {
    clearTimer();
    if (!lifted) return;
    const wasDragging = dragging;
    const target = touchTarget;
    cleanup();
    if (wasDragging) {
      clearAutoEnter();
      if (target && target.kind !== 'none') {
        performMove(target.path);
      } else {
        dragSource = null; // dropped nowhere
        dragPayload = [];
      }
      suppressRowClicksUntil = Date.now() + 800;
    } else {
      // Lifted but not dragged → open the context menu.
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) { /* noop */ } }
      openContextMenuAt(startX, startY, row);
      dragSource = null;
      dragPayload = [];
      suppressRowClicksUntil = Date.now() + 800;
    }
  }, { passive: true });

  row.addEventListener('touchcancel', () => {
    cleanup();
    dragSource = null;
    dragPayload = [];
    clearDropTargets();
    clearAutoEnter();
  });
}

// Capture-phase: right after a long-press, suppress the synthetic click when
// it lands on a row, so it doesn't navigate the row (`.file-row.dir` click
// handler) or close the menu (app.js's global click-to-dismiss runs in the
// bubble phase). Clicks elsewhere (context-menu items, toolbar, empty space)
// pass through untouched.
document.addEventListener('click', (e) => {
  if (Date.now() < suppressRowClicksUntil && e.target.closest('.file-row')) {
    suppressRowClicksUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

async function calculateFolderSize(row, path) {
  const sizeCell = row ? row.querySelector('.file-size') : null;
  const prevHtml = sizeCell ? sizeCell.innerHTML : '';
  if (sizeCell) sizeCell.innerHTML = iconSvg('refresh-cw', 'spin');
  const name = row ? (row.dataset.name || path) : path;
  try {
    const res = await API.getPathSize(path);
    const sizeText = formatSize(res.size);
    if (sizeCell && document.contains(sizeCell)) sizeCell.textContent = sizeText;
    showToast(`${name}: ${sizeText}`, 'info');
  } catch (e) {
    if (sizeCell && document.contains(sizeCell)) sizeCell.innerHTML = prevHtml;
    showToast('计算大小失败: ' + e.message, 'error');
  }
}

async function handleContextAction(action, file, anchorRow = null) {
  switch (action) {
    case 'download':
      if (file.isDir) await downloadFolder(file.path, file.name);
      else await downloadFile(file.path, file.name, file.size);
      break;
    case 'share':
      showShareModal([file]);
      break;
    case 'move':
      showMoveModal([file]);
      break;
    case 'calc-size':
      await calculateFolderSize(anchorRow, file.path);
      break;
    case 'rename':
      showRenameModal(file);
      break;
    case 'acl':
      if (typeof openAdminAt === 'function') {
        openAdminAt('acl', { prefillPath: file.path ? '/' + file.path : '/' });
      }
      break;
    case 'delete':
      showDeleteConfirm(file);
      break;
  }
}

// ── Transfers (upload/download tasks with progress & resume) ──

let transfers = [];
let nextTransferId = 1;

function addTransfer(transfer) {
  transfer.id = nextTransferId++;
  // Tasks run as soon as they are added (no queue), so this is the true start
  // of the elapsed clock used for the average-speed readout.
  transfer._startedAt = performance.now();
  transfers.push(transfer);
  renderTransfers();
}

function updateTransfer(id, patch) {
  const t = transfers.find(x => x.id === id);
  if (!t) return;
  // A user-cancelled row is final: late engine events (e.g. a progress tail
  // or an error after the force-cancel failsafe fired) must not resurrect it.
  if (t.status === 'cancelled' && patch.status && patch.status !== 'cancelled') return;
  // Feed the speed estimator BEFORE overwriting `done` — it needs the delta
  // against the previous byte count.
  if (patch.done != null && patch.done !== t.done) noteSpeed(t, patch.done);
  Object.assign(t, patch);
  // Freeze the elapsed clock on the first final state so a row rendered again
  // later (another transfer still ticking) doesn't inflate 耗时/平均.
  if (!t._endedAt && (t.status === 'done' || t.status === 'error' || t.status === 'cancelled')) {
    t._endedAt = performance.now();
  }
  renderTransfers();
}

function removeTransfer(id, animate = false) {
  const t = transfers.find(x => x.id === id);
  if (t) {
    clearTimeout(t._cancelTimer);
    clearTimeout(t._autoRemoveTimer);
  }
  const doRemove = () => {
    transfers = transfers.filter(x => x.id !== id);
    renderTransfers();
  };
  if (animate) {
    const row = document.querySelector(`#transfers-list [data-xfer-id="${id}"]`);
    if (row && !row.classList.contains('removing')) {
      row.classList.add('removing');
      setTimeout(doRemove, 180);
      return;
    }
  }
  doRemove();
}

function scheduleAutoRemoveTransfer(id, delay = 5500) {
  const t = transfers.find(x => x.id === id);
  if (!t) return;
  clearTimeout(t._autoRemoveTimer);
  t._autoRemoveTimer = setTimeout(() => {
    const panel = document.getElementById('transfers-panel');
    if (panel && panel.matches(':hover')) {
      scheduleAutoRemoveTransfer(id, 2000);
      return;
    }
    removeTransfer(id, true);
  }, delay);
}

function transferStatusLabel(t) {
  // All data has been flushed to the server but it hasn't confirmed COMPLETE
  // yet (a long phase on low-bandwidth / high-latency links). Show a clear
  // "finalizing" state so it never reads as a stuck 99%.
  if (t.finalizing) return `${iconSvg('refresh-cw', 'spin')} 完成中`;
  switch (t.status) {
    case 'active': return '...';
    // User pressed cancel; the engine hasn't confirmed the abort yet.
    case 'cancelling': return `${iconSvg('refresh-cw', 'spin')} 取消中`;
    case 'done': return `${iconSvg('check')} 已完成`;
    case 'error': return `${iconSvg('alert-circle')} 失败`;
    case 'cancelled': return `${iconSvg('x')} 已取消`;
    default: return '';
  }
}

function transferPct(t) {
  if (t.total > 0) {
    const pct = Math.min(100, Math.round(((t.done || 0) / t.total) * 100));
    // Since libfw 0.2.4 the engine reports server-confirmed progress, so
    // `done` only reaches 100% when the transfer is actually complete. Keep
    // a 99 cap while active purely so we never show 100% before the
    // post-completion 'done' state.
    return t.status === 'active' || t.status === 'cancelling' ? Math.min(99, pct) : pct;
  }
  return 0;
}

// While finalizing, show the REAL percentage (98→100%) so the bar visibly
// fills to completion instead of sitting frozen at the 99% active cap.
function finalizingPct(t) {
  if (t.total > 0) return Math.min(100, Math.round(((t.done || 0) / t.total) * 100));
  return 99;
}

// ── Transfers: live speed readout ──
//
// The SDK's progress events only carry `{ done, total }`, so throughput is
// derived here from successive (timestamp, bytes) samples. An EWMA smooths the
// number so it doesn't flicker with every chunk ack, and the readout decays
// (rather than freezing on a stale value) when progress stalls or the transfer
// enters the finalize handshake.
const SPEED_MIN_DT_MS = 150;   // ignore micro-windows (bursty chunk acks)
const SPEED_STALE_MS = 2000;   // no sample for this long → speed reads 0
const SPEED_EWMA = 0.4;        // weight of the newest sample

function noteSpeed(t, done) {
  const now = performance.now();
  if (t._startedAt == null) t._startedAt = now;
  const prev = t._spdPrev;
  if (!prev || done < prev.bytes) {
    // First sample, or progress went backwards (a new item inside a batch):
    // restart the measurement window instead of producing a bogus rate.
    t._spdPrev = { at: now, bytes: done };
    if (prev) t._spd = 0;
    return;
  }
  const dt = now - prev.at;
  if (dt < SPEED_MIN_DT_MS) return; // keep accumulating on the previous sample
  const inst = ((done - prev.bytes) * 1000) / dt;
  t._spd = t._spd ? t._spd * (1 - SPEED_EWMA) + inst * SPEED_EWMA : inst;
  // Remember the typical sample spacing: on a slow link progress events are
  // seconds apart, so the readout must stay valid for a matching while (see
  // transferSpeed) instead of blanking right after every update.
  t._spdDt = t._spdDt ? t._spdDt * 0.7 + dt * 0.3 : dt;
  t._spdPrev = { at: now, bytes: done };
}

// Current throughput in bytes/second; 0 when unknown or stalled.
function transferSpeed(t) {
  if (!t._spd || !t._spdPrev) return 0;
  const limit = Math.max(SPEED_STALE_MS, 3 * (t._spdDt || 0));
  if (performance.now() - t._spdPrev.at > limit) return 0;
  return t._spd;
}

// Whole-task average throughput (bytes finished since the task started).
function transferElapsedMs(t) {
  if (!t._startedAt) return 0;
  return (t._endedAt || performance.now()) - t._startedAt;
}

function transferAvgSpeed(t) {
  const ms = transferElapsedMs(t);
  return ms > 0 && t.done > 0 ? (t.done * 1000) / ms : 0;
}

function formatSpeed(bytesPerSec) {
  if (!(bytesPerSec > 0)) return '';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s', 'TB/s'];
  let n = bytesPerSec;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
}

function formatDuration(ms) {
  if (!(ms > 0)) return '';
  const s = ms / 1000;
  if (s < 1) return s.toFixed(1) + 's';
  if (s < 60) return s.toFixed(0) + 's';
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return `${m}m${String(rest).padStart(2, '0')}s`;
}

// The muted line under the progress bar: `上传 · 2.1 GB · 88.4 MB/s`.
//
// Split into two spans so a progress tick can patch plain `textContent`
// instead of re-parsing HTML several times per second: the size moves only
// when `total` is refined (folder downloads), the stats move constantly.
function transferSubHead(t) {
  const size = t.total > 0 ? ` · ${formatSize(t.total)}` : '';
  return (t.kind === 'upload' ? '上传' : '下载') + size;
}

// ` · …` suffix with the live stats. Empty until they are meaningful, so an
// active row never shows a placeholder or a stale number.
function transferSubExtra(t) {
  const parts = [];
  if (t.status === 'done') {
    const dur = formatDuration(transferElapsedMs(t));
    const avg = formatSpeed(transferAvgSpeed(t));
    if (dur) parts.push(`耗时 ${dur}`);
    if (avg) parts.push(`平均 ${avg}`);
  } else if (t.status === 'active' || t.status === 'cancelling') {
    if (t.finalizing) {
      parts.push('校验中');
    } else {
      const spd = formatSpeed(transferSpeed(t));
      if (spd) parts.push(spd);
    }
  }
  return parts.map(p => ' · ' + p).join('');
}

function transferSubHtml(t) {
  const err = t.error ? ` · <span class="err">${escapeHtml(t.error)}</span>` : '';
  return `<span class="transfer-sub-head">${escapeHtml(transferSubHead(t))}</span>`
    + `<span class="transfer-speed">${escapeHtml(transferSubExtra(t))}</span>${err}`;
}

// ── Transfers: live adaptive-tuning readout ──
//
// libfw-client's tuning engine (autoTune) emits `{ type: 'tuning', phase,
// params, stats }` events while a transfer runs. The panel shows the latest
// state in a compact bar above the transfer list; `Libfw.tuning` holds the
// most recent snapshot so a transfer started before this UI subscribed still
// renders correctly.

const PHASE_LABEL = {
  uninitialized: 'tuning —',
  ramping: 'tuning ↑',
  settled: 'tuned ✓',
  degraded: 'degraded ⚠',
};

function fmtChunk(n) {
  if (n == null || isNaN(n)) return '—';
  if (n < 1024) return n + ' B';
  const u = ['KiB', 'MiB', 'GiB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}

function renderTuningBar() {
  const bar = document.getElementById('tuning-bar');
  if (!bar) return;
  const t = Libfw.tuning;
  // Show the statistics bar from the START of a transfer (with the configured
  // static values) so it is visible while transmitting, not only after the
  // engine has finished a measurement window. It updates live as tuning
  // `{ type: 'tuning' }` events arrive. Hide it when tuning is off or nothing
  // is currently transferring.
  const hasActive = transfers.some(x => x.status === 'active');
  if (!Libfw.opts.autoTune || !hasActive) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  const p = t.params || {};
  const s = t.stats || {};
  // Fall back to the configured values until the engine reports its own.
  const o = Libfw.opts || {};
  set('tuning-phase', (t.phase && PHASE_LABEL[t.phase]) || 'tuning —');
  set('tuning-conc', p.concurrency != null ? p.concurrency : (o.concurrency != null ? o.concurrency : '—'));
  set('tuning-uw', p.uploadWindow != null ? p.uploadWindow : (o.uploadWindow != null ? o.uploadWindow : '—'));
  set('tuning-dw', p.downloadWindow != null ? p.downloadWindow : (o.downloadWindow != null ? o.downloadWindow : '—'));
  set('tuning-chunk', p.chunkSize != null ? fmtChunk(p.chunkSize) : fmtChunk(o.chunkSize));
  set('tuning-rtt', s.rttMs != null ? Math.round(s.rttMs) + 'ms' : '—');
  set('tuning-mbps', s.mbps != null ? s.mbps.toFixed(1) : '—');
}

// Subscribe once on boot: every tuning event refreshes the bar live.
Libfw.onTuningChange = renderTuningBar;

// HTML of one transfer row. `data-sig` carries a signature of the parts that
// require a DOM rebuild when they change (status/error/finalizing); pure
// progress updates only patch numbers in place (see renderTransfers).
function transferRowHtml(t) {
  const done = t.status === 'done';
  // "finalizing": all bytes flushed to the server but COMPLETE not yet
  // confirmed — the row keeps an animated bar instead of freezing at 99%.
  const finalizing = t.status === 'active' && !!t.finalizing;
  const finished = done || t.status === 'error' || t.status === 'cancelled';
  const cancelling = t.status === 'cancelling';
  const canRetry = (t.status === 'error' || t.status === 'cancelled') && typeof t.run === 'function';
  const retryBtn = canRetry
    ? `<button class="btn btn-sm" data-xfer-retry="${t.id}" title="重试" aria-label="重试">${iconSvg('refresh-cw')}</button>`
    : '';
  const action = finished
    ? `${retryBtn}<button class="btn btn-sm" data-xfer-remove="${t.id}" title="移除">${iconSvg('x')}</button>`
    : `<button class="btn btn-sm" data-xfer-cancel="${t.id}" title="取消"${cancelling ? ' disabled' : ''}>${iconSvg('x')}</button>`;
  const arrow = iconSvg(t.kind === 'upload' ? 'upload' : 'download');
  const pctVal = done ? 100 : (finalizing ? finalizingPct(t) : transferPct(t));
  return `
    <div class="transfer-row" data-xfer-id="${t.id}" data-sig="${transferRowSig(t)}">
      <div class="transfer-top">
        <span class="transfer-name" title="${escapeHtml(t.name)}">${arrow} ${escapeHtml(t.name)}</span>
        <span class="transfer-right">
          <span class="transfer-pct"><span class="transfer-pct-num">${done ? '100%' : pctVal + '%'}</span> <span class="transfer-status">${transferStatusLabel(t)}</span></span>
          ${action}
        </span>
      </div>
      <div class="progress-bar"><div class="progress-fill${finalizing ? ' finalizing' : ''}" style="width:${pctVal}%"></div></div>
      <div class="transfer-sub">${transferSubHtml(t)}</div>
    </div>`;
}

// Row signature: when it changes the row HTML must be rebuilt (button kind,
// status label, error text); otherwise the row is patched in place.
function transferRowSig(t) {
  return `${t.status}|${!!t.finalizing}|${t.error || ''}`;
}

function wireTransferActions() {
  document.querySelectorAll('#transfers-list [data-xfer-retry]').forEach(btn => {
    btn.onclick = () => {
      const t = transfers.find(x => x.id === parseInt(btn.dataset.xferRetry, 10));
      if (!t || typeof t.run !== 'function') return;
      clearTimeout(t._autoRemoveTimer);
      clearTimeout(t._cancelTimer);
      t._startedAt = performance.now();
      t._endedAt = null;
      t._spd = 0;
      t._spdPrev = null;
      t._spdDt = 0;
      t.done = 0;
      t.error = null;
      t.finalizing = false;
      t.run();
    };
  });
  document.querySelectorAll('#transfers-list [data-xfer-remove]').forEach(btn => {
    btn.onclick = () => removeTransfer(parseInt(btn.dataset.xferRemove), true);
  });
  document.querySelectorAll('#transfers-list [data-xfer-cancel]').forEach(btn => {
    btn.onclick = () => {
      const t = transfers.find(x => x.id === parseInt(btn.dataset.xferCancel));
      if (t) requestCancel(t);
    };
  });
}

function renderTransfers() {
  const panel = document.getElementById('transfers-panel');
  const list = document.getElementById('transfers-list');
  const metaEl = document.getElementById('transfers-title-meta');
  if (!panel || !list) return;
  if (transfers.length === 0) {
    panel.classList.remove('visible');
    renderTransfers._rowIds = '';
    if (metaEl) metaEl.textContent = '';
    return;
  }
  panel.classList.add('visible');
  if (metaEl) {
    const active = transfers.filter(x => x.status === 'active' || x.status === 'cancelling');
    if (active.length > 0) {
      const sumPct = active.reduce((s, x) => s + (x.finalizing ? finalizingPct(x) : transferPct(x)), 0);
      const avgPct = Math.round(sumPct / active.length);
      metaEl.textContent = `· ${active.length} 进行中 ${avgPct}%`;
    } else {
      metaEl.textContent = `· ${transfers.length} 项`;
    }
  }
  renderTuningBar();

  // Progress events stop during the finalize handshake (and can stall on a
  // dead link), so a slow tick keeps the speed readout honest: it decays to
  // blank instead of freezing on a number that is no longer true.
  ensureSpeedTicker();

  // Rebuild the DOM only when the row SET changes (a transfer added or
  // removed). Progress updates then patch each row's numbers in place —
  // a full innerHTML rebuild on every progress tick used to destroy the
  // hovered X button and re-create it, which read as constant flickering.
  const ids = transfers.map(t => t.id).join(',');
  if (ids !== renderTransfers._rowIds) {
    renderTransfers._rowIds = ids;
    list.innerHTML = transfers.map(transferRowHtml).join('');
    wireTransferActions();
  }

  transfers.forEach(t => {
    const row = list.querySelector(`[data-xfer-id="${t.id}"]`);
    if (!row) return;
    if (row.dataset.sig !== transferRowSig(t)) {
      // Status/error changed → replace just this row (rare, so the momentary
      // hover reset is imperceptible).
      row.outerHTML = transferRowHtml(t);
      wireTransferActions();
      return;
    }
    // Same state: patch the moving numbers only (never overwrite statusEl
    // HTML on progress ticks so `.spin` SVG animations don't reset).
    const done = t.status === 'done';
    const finalizing = t.status === 'active' && !!t.finalizing;
    const pctVal = done ? 100 : (finalizing ? finalizingPct(t) : transferPct(t));
    const pctNumEl = row.querySelector('.transfer-pct-num');
    if (pctNumEl) pctNumEl.textContent = done ? '100%' : pctVal + '%';
    const fillEl = row.querySelector('.progress-fill');
    if (fillEl) fillEl.style.width = pctVal + '%';
    // Patch the muted metadata line in place: plain text writes, no HTML churn.
    const headEl = row.querySelector('.transfer-sub-head');
    if (headEl) headEl.textContent = transferSubHead(t);
    const spdEl = row.querySelector('.transfer-speed');
    if (spdEl) spdEl.textContent = transferSubExtra(t);
  });
}

// While anything is in flight, re-render once a second so the throughput
// figure reflects reality even when no progress event arrives (stall or the
// post-transfer finalize wait). Stops as soon as everything has settled.
let speedTicker = null;
function ensureSpeedTicker() {
  if (speedTicker != null) return;
  speedTicker = setInterval(() => {
    const busy = transfers.some(x => x.status === 'active' || x.status === 'cancelling');
    if (!busy) {
      clearInterval(speedTicker);
      speedTicker = null;
      return;
    }
    renderTransfers();
  }, 1000);
}

// User pressed the X on an active transfer.
//
// Feedback is immediate ('cancelling' state) and the abort is targeted at
// the transfer's ENGINE id (learned via the facade's onId callback) — using
// the UI's list id used to hit whatever transfer happened to share that
// number, which is why cancel sometimes did nothing.
//
// Failsafe: the engine only notices the abort at chunk boundaries (large
// chunks on a slow link can delay that a long while). If it hasn't settled
// after a grace period, the row is marked cancelled anyway — the engine's
// eventual rejection then lands on an already-cancelled row (ignored).
const CANCEL_GRACE_MS = 4000;

function requestCancel(t) {
  if (t.status !== 'active' && t.status !== 'cancelling') return;
  const firstClick = t.status === 'active';
  updateTransfer(t.id, { status: 'cancelling' });
  if (firstClick) {
    if (t.engineId != null) {
      Libfw.cancel(t.engineId);
    }
    clearTimeout(t._cancelTimer);
    t._cancelTimer = setTimeout(() => {
      const cur = transfers.find(x => x.id === t.id);
      if (cur && (cur.status === 'active' || cur.status === 'cancelling')) {
        updateTransfer(t.id, { status: 'cancelled', finalizing: false });
      }
    }, CANCEL_GRACE_MS);
  }
}

// ── Upload (via libfw SDK) ──
//
// Uploads go through the libfw-client SDK, which handles chunking, zstd
// compression and x-libfw-offset resume itself. The SDK builds `/file/{path}`
// from each plan entry; the wrapper prefixes every plan path with the
// destination directory shadow (`{dirShadow}/{rel}`) and the server's
// compound-shadow decoder resolves the real target — no per-file tokens are
// minted. Resume state is persisted per plan path in IndexedDB by the SDK.
// Refresh the listing shortly after an upload finishes, debounced so a batch
// of concurrent uploads only triggers one reload.
let uploadRefreshTimer = null;
function scheduleUploadRefresh() {
  clearTimeout(uploadRefreshTimer);
  uploadRefreshTimer = setTimeout(() => loadFiles(currentPath), 500);
}

function applyTransferProgress(t, ev) {
  if (!ev || ev.type !== 'progress') return;
  updateTransfer(t.id, {
    done: ev.done,
    total: ev.total,
    finalizing: !!(ev.total > 0 && ev.done / ev.total >= 0.98),
  });
}

function finalizeTransferError(t, e, override = {}) {
  const cancelled = e && (e.code === 'cancelled' || e.code === 'abort' || e.name === 'AbortError');
  // The SDK's own `too-large` cap can still trip mid-transfer — the up-front
  // check misses when a size changed since the listing, or when the size probe
  // failed — so word it like the pre-flight does.
  const tooLarge = !cancelled && !!(e && e.code === 'too-large');
  updateTransfer(t.id, {
    status: cancelled ? 'cancelled' : 'error',
    done: override.done ?? t.done,
    total: override.total ?? t.total,
    error: cancelled ? '' : (tooLarge
      ? fallbackLimitMessage(Number(override.total ?? t.total) || 0, fallbackLimit())
      : (e && e.message) || String(e)),
    finalizing: false,
  });
}

async function handleUpload(input) {
  // Accept both raw File objects (legacy callers, e.g. a stale cached app.js)
  // and { file, relPath } items, then drop anything without a File.
  const items = Array.from(input || [])
    .map((it) =>
      it instanceof File
        ? { file: it, relPath: it.webkitRelativePath || it.name }
        : it
    )
    .filter((it) => it && it.file);
  if (!items.length) return;

  const destPath = currentPath || '';
  if (!currentWritable) {
    showToast('此文件夹不允许上传', 'error');
    return;
  }

  // One write token for the destination; the server binds it to an opaque
  // shadow of the real directory path. This directory token covers the whole
  // subtree (the server authorizes the DECODED real path with prefix
  // semantics); its shadow is reused as the prefix of every plan path.
  let tokenResp;
  try {
    tokenResp = await API.getToken(destPath || '/', 'write');
  } catch (e) {
    showToast('上传被拒绝: ' + e.message, 'error');
    return;
  }

  const total = items.reduce((s, it) => s + (it.file.size || 0), 0);
  const name = items.length === 1 ? items[0].relPath : `${items.length} 个文件`;
  const t = {
    kind: 'upload',
    name,
    total,
    done: 0,
    status: 'active',
    error: null,
  };
  addTransfer(t);
  t.run = () => runUploadTask(t, destPath, tokenResp.token, tokenResp.path, items);
  t.run();
}

async function runUploadTask(t, destPath, token, dirShadow, items) {
  t.status = 'active';
  t.error = null;
  t.finalizing = false;
  renderTransfers();
  try {
    await Libfw.upload(destPath, token, dirShadow, items, (ev) => {
      applyTransferProgress(t, ev);
    }, (id) => { t.engineId = id; });
    updateTransfer(t.id, { status: 'done', done: t.total, finalizing: false });
    scheduleUploadRefresh();
  } catch (e) {
    finalizeTransferError(t, e);
  }
}

// ── Downloads (via libfw SDK) ──
//
// All downloads go through the libfw-client SDK (`downloadFile` /
// `downloadFolder`). Since 0.1.3 the SDK handles the save path itself: with
// the File System Access API it streams into a user-picked directory;
// without it (`downloadMode: 'auto'`) single files are saved via a normal
// browser download and folders are packed into a `.zip` and downloaded — no
// feature detection needed here apart from the size guard below.

// ── Browser-fallback size guard ──
//
// Without the File System Access API the SDK cannot stream to disk: it
// buffers a whole transfer in memory and only then saves it. libfw-client
// refuses anything above `maxFallbackBytes`, but only once the transfer is
// already running — and for a folder only when the running total crosses the
// cap — so a doomed download burns its bandwidth first (and a folder produces
// no file at all). These helpers reject it up front instead, using the same
// cap the SDK applies (`[libfw] max_fallback_bytes`).

// The fallback cap that applies in THIS browser: 0 with the FS API, where
// transfers stream to disk and nothing is buffered in memory.
function fallbackLimit() {
  return Libfw.supportsFsAccess() ? 0 : Libfw.fallbackLimit();
}

// Message for a download that cannot fit the fallback buffer. `total` is the
// size that overflowed (`0` when only the cap is known) and `limit` the cap.
function fallbackLimitMessage(total, limit) {
  const size = total > 0 ? `本次约 ${formatSize(total)}，` : '';
  return '当前浏览器不支持边下载边写入磁盘，需先在内存中缓存后下载：'
    + `${size}超过上限 ${formatSize(limit)}。`
    + '请改用 Chrome / Edge 等支持文件系统访问的浏览器，或分批下载。';
}

// Bytes `path` will occupy in the fallback buffer: the size from the listing
// for a plain file, or the server's recursive size for a folder (`limit`
// short-circuits that walk). `NaN` when unknown — the transfer then starts
// and the SDK's own cap backstops it.
async function fallbackBytes(path, knownSize, limit) {
  if (Number.isFinite(knownSize)) return knownSize;
  try {
    const res = await API.getPathSize(path, limit);
    if (res && Number.isFinite(res.size)) return res.size;
  } catch (e) { /* a failed probe must not block the download */ }
  return NaN;
}

// Throw when `bytes` — plus `already` bytes buffered by earlier items of the
// same batch — does not fit the browser's in-memory fallback.
function ensureFallbackFits(bytes, already = 0) {
  const limit = fallbackLimit();
  if (limit <= 0 || !Number.isFinite(bytes)) return;
  const total = already + bytes;
  if (total > limit) throw new Error(fallbackLimitMessage(total, limit));
}

// Guard for one download. Call ONLY when `fallbackLimit() > 0`: with the FS
// API nothing is buffered, and probing the size would put an awaited request in
// front of the directory picker, which must stay in the click's user gesture.
async function guardFallbackSize(path, knownSize) {
  const limit = fallbackLimit();
  if (limit <= 0) return;
  ensureFallbackFits(await fallbackBytes(path, knownSize, limit));
}

function downloadFile(path, name, size) {
  (async () => {
    // Size guard first: it must reject an oversized fallback download before a
    // token is fetched (and before the picker opens) — see the helpers above.
    await guardFallbackSize(path, size);
    // File System Access requires a live user gesture when the picker opens.
    // Ask for the directory before any awaited token fetch so the browser keeps
    // the activation alive; otherwise the SDK may throw SecurityError and fall
    // back to a raw, non-chunked browser download. On browsers WITHOUT the FS
    // API there is no picker to pre-warm: the SDK itself saves those downloads
    // (single file via a normal browser download, folder as an uncompressed
    // `.zip`), so skip it and let that fallback run.
    if (Libfw.supportsFsAccess()) await Libfw.ensureDirectoryHandle();
    const tokenResp = await API.getToken(path, 'read');
    const t = { kind: 'download', name, total: 0, done: 0, status: 'active', error: null };
    addTransfer(t);
    // The SDK builds `/file/{path}` from the path we give it, which must be
    // the opaque shadow bound to the token (`tokenResp.path`) — the display
    // path we sent would fail the server's codec decode.
    t.run = () => runFileDownloadTask(t, tokenResp.path, name, tokenResp.token);
    t.run();
  })().catch(e => {
    if (e && e.name === 'AbortError') return;
    showToast('下载被拒绝: ' + (e.message || String(e)), 'error');
  });
}

async function runFileDownloadTask(t, path, name, token) {
  t.status = 'active';
  t.error = null;
  t.finalizing = false;
  renderTransfers();
  try {
    // libfw-client 0.3.0 saves the file itself (streamed into a user-picked
    // directory via FS API, or via a traditional browser download). The SDK
    // sends the opaque shadow path over HTTP; the embedded server decodes it
    // to the real path the token is bound to. `name` is the display leaf
    // name the file is saved under — the shadow would be a useless filename.
    const done = await Libfw.downloadFile(token, path, name, (ev) => {
      applyTransferProgress(t, ev);
    }, (id) => { t.engineId = id; });
    updateTransfer(t.id, { status: 'done', done, finalizing: false });
    scheduleAutoRemoveTransfer(t.id);
  } catch (e) {
    finalizeTransferError(t, e);
  }
}

function downloadFolder(path, name) {
  (async () => {
    // Size guard first (same rationale as `downloadFile`): a folder's total is
    // only known to the server — `FileEntry.size` is the directory entry's own
    // size, not a recursive sum.
    await guardFallbackSize(path, undefined);
    // Keep the directory-picker call in the same user-gesture chain as the
    // click, otherwise the browser rejects it with SecurityError and the SDK
    // may then fall back to a whole-file browser download. Skipped entirely on
    // browsers without the FS API, where the SDK packs the tree into a `.zip`
    // and saves it via a normal browser download (see `downloadFile`).
    if (Libfw.supportsFsAccess()) await Libfw.ensureDirectoryHandle();
    const tokenResp = await API.getToken(path, 'read');
    const t = { kind: 'download', name, total: 0, done: 0, status: 'active', error: null };
    addTransfer(t);
    // Same as single files: the SDK walks `/dir/{path}` from this path, so
    // it must be the opaque shadow, not the display path we sent.
    t.run = () => runFolderDownloadTask(t, tokenResp.path, name, tokenResp.token);
    t.run();
  })().catch(e => {
    if (e && e.name === 'AbortError') return;
    showToast('下载被拒绝: ' + (e.message || String(e)), 'error');
  });
}

async function runFolderDownloadTask(t, path, name, token) {
  t.status = 'active';
  t.error = null;
  t.finalizing = false;
  renderTransfers();
  try {
    // libfw-client 0.3.0 downloads the whole tree itself over HTTP
    // (streamed into a user-picked directory via FS API, or packed into a
    // `.zip` and saved via a normal browser download). It sends the opaque
    // shadow path; the embedded server decodes it to the real root path the
    // token is bound to, and every listed child comes back as a shadow too.
    const bytes = await Libfw.downloadFolder(token, path, (ev) => {
      applyTransferProgress(t, ev);
    }, (id) => { t.engineId = id; });
    updateTransfer(t.id, { status: 'done', done: bytes, finalizing: false });
    scheduleAutoRemoveTransfer(t.id);
  } catch (e) {
    finalizeTransferError(t, e);
  }
}

function showRenameModal(file, onDone = null) {
  const name = String(file.name || '');
  const lastDot = !file.isDir ? name.lastIndexOf('.') : -1;
  showModal('重命名', `
    <label>为 "${escapeHtml(name)}" 输入新名称:</label>
    <input type="text" id="rename-input" value="${escapeHtml(name)}">
  `, async () => {
    const input = document.getElementById('rename-input');
    const newName = input.value.trim();
    if (!newName) {
      showModalInputError(input, '名称不能为空');
      return;
    }
    if (newName === name) {
      hideModal();
      return;
    }
    try {
      await API.renameFile(file.path, newName);
      hideModal();
      showToast('已重命名', 'success');
      if (typeof onDone === 'function') {
        const parent = String(file.path || '').split('/').slice(0, -1).join('/');
        const newPath = parent ? parent + '/' + newName : newName;
        onDone(newPath, newName);
      } else {
        loadFiles(currentPath);
      }
    } catch (e) {
      showToast('重命名失败: ' + e.message, 'error');
    }
  }, { selectEnd: lastDot > 0 ? lastDot : undefined });
}

function computeMovable(items, destDir) {
  const normalizedDest = String(destDir || '').replace(/^\/+|\/+$/g, '');
  return (items || []).filter(it => {
    const destPath = (normalizedDest ? normalizedDest + '/' : '') + it.name;
    if (destPath === it.path) return false;
    if (it.isDir) {
      if (it.path === normalizedDest) return false;
      if (normalizedDest.startsWith(it.path + '/')) return false;
    }
    return true;
  });
}

function showDirectoryPickerModal(opts = {}) {
  const {
    title = '选择目录',
    initialPath = '',
    okText = '确定',
    requireWritable = false,
    allowRoot = true,
    excludePaths = [],
    checkMovable = null,
    onConfirm = null,
  } = opts;

  let pickerPath = String(initialPath || '').replace(/^\/+|\/+$/g, '');
  let pickerWritable = false;
  let pickerSeq = 0;
  let mkdirOpen = false;
  const excluded = (excludePaths || []).map(p => String(p || '').replace(/^\/+|\/+$/g, '')).filter(Boolean);

  const isExcluded = (p) => excluded.some(ex => p === ex || p.startsWith(ex + '/'));

  const bodyHtml = `
    <div class="dir-picker">
      <div class="dir-picker-nav" id="dp-nav"></div>
      <div class="dir-picker-mkdir-wrap" id="dp-mkdir-wrap" style="display:none">
        <button type="button" class="btn btn-sm" id="dp-mkdir-toggle">${iconSvg('folder-plus')}<span>新建文件夹</span></button>
        <div class="dir-picker-mkdir" id="dp-mkdir-form" style="display:none">
          <input type="text" id="dp-mkdir-input" placeholder="新文件夹名称" autocomplete="off">
          <button type="button" class="btn btn-sm btn-primary" id="dp-mkdir-ok">创建</button>
          <button type="button" class="btn btn-sm" id="dp-mkdir-cancel">取消</button>
        </div>
      </div>
      <div class="dir-picker-list" id="dp-list">
        <div class="dir-picker-empty">${iconSvg('refresh-cw', 'spin')} 加载中...</div>
      </div>
      <div class="dir-picker-status" id="dp-status"></div>
    </div>`;

  showModal(title, bodyHtml, async () => {
    if (!allowRoot && !pickerPath) return;
    if (requireWritable && !pickerWritable) return;
    if (typeof checkMovable === 'function' && !checkMovable(pickerPath)) return;
    if (typeof onConfirm === 'function') {
      await onConfirm(pickerPath);
    } else {
      hideModal();
    }
  }, { okText });

  const navEl = document.getElementById('dp-nav');
  const listEl = document.getElementById('dp-list');
  const statusEl = document.getElementById('dp-status');
  const mkdirWrap = document.getElementById('dp-mkdir-wrap');
  const mkdirToggle = document.getElementById('dp-mkdir-toggle');
  const mkdirForm = document.getElementById('dp-mkdir-form');
  const mkdirInput = document.getElementById('dp-mkdir-input');
  const mkdirOk = document.getElementById('dp-mkdir-ok');
  const mkdirCancel = document.getElementById('dp-mkdir-cancel');
  const okBtn = document.getElementById('modal-ok');

  if (okBtn) okBtn.disabled = true;

  const setMkdirVisible = (show) => {
    mkdirOpen = show;
    if (mkdirForm) mkdirForm.style.display = show ? 'flex' : 'none';
    if (mkdirToggle) mkdirToggle.style.display = show ? 'none' : '';
    if (show && mkdirInput) {
      mkdirInput.value = '';
      setTimeout(() => mkdirInput.focus(), 20);
    }
  };

  const renderNav = () => {
    if (!navEl) return;
    const parts = pickerPath.split('/').filter(Boolean);
    let html = `<button type="button" class="dp-crumb" data-dp-path="">${iconSvg('home')} 主页</button>`;
    if (parts.length > 0) html += '<span class="sep">/</span>';
    let cum = '';
    parts.forEach((p, i) => {
      cum += (i > 0 ? '/' : '') + p;
      if (i === parts.length - 1) {
        html += `<span class="dp-crumb-cur">${escapeHtml(p)}</span>`;
      } else {
        html += `<button type="button" class="dp-crumb" data-dp-path="${escapeHtml(cum)}">${escapeHtml(p)}</button><span class="sep">/</span>`;
      }
    });
    navEl.innerHTML = html;
    navEl.querySelectorAll('[data-dp-path]').forEach(btn => {
      btn.addEventListener('click', () => loadDir(btn.dataset.dpPath || ''));
    });
  };

  const updateStatus = () => {
    let blocked = false;
    let msg = '';
    let cls = 'dir-picker-status';
    if (!allowRoot && !pickerPath) {
      blocked = true;
      msg = '请选择一个子目录';
      cls += ' warn';
    } else if (requireWritable && !pickerWritable) {
      blocked = true;
      msg = '只读目录，请选择其他位置';
      cls += ' warn';
    } else if (typeof checkMovable === 'function' && !checkMovable(pickerPath)) {
      blocked = true;
      msg = '选中项已在此目录中';
      cls += ' warn';
    } else if (pickerWritable) {
      msg = `目标目录可写 · ${pickerPath ? '/' + pickerPath : '/'}`;
      cls += ' ok';
    } else {
      msg = `当前选择 · ${pickerPath ? '/' + pickerPath : '/'}`;
    }
    if (statusEl) {
      statusEl.className = cls;
      statusEl.textContent = msg;
    }
    if (okBtn) okBtn.disabled = blocked;
  };

  const loadDir = async (target) => {
    const seq = ++pickerSeq;
    pickerPath = String(target || '').replace(/^\/+|\/+$/g, '');
    setMkdirVisible(false);
    renderNav();
    if (listEl) listEl.innerHTML = `<div class="dir-picker-empty">${iconSvg('refresh-cw', 'spin')} 加载中...</div>`;
    if (okBtn) okBtn.disabled = true;
    try {
      const data = await API.listFiles(pickerPath);
      if (seq !== pickerSeq || !isModalOpen()) return;
      pickerWritable = !!data.writable;
      const canCreate = !SHARE && (pickerWritable || !!(currentUser && currentUser.is_admin && !data.is_share_root));
      if (mkdirWrap) mkdirWrap.style.display = canCreate ? 'flex' : 'none';

      const dirs = (data.entries || [])
        .filter(e => e.is_dir && !isExcluded(e.path))
        .sort((a, b) => compareEntries(a, b, 'name', 'asc'));

      let html = '';
      if (pickerPath) {
        const parent = pickerPath.split('/').slice(0, -1).join('/');
        html += `<button type="button" class="dir-picker-item dp-up" data-dp-go="${escapeHtml(parent)}">${iconSvg('corner-up-left')}<span>..（返回上级）</span></button>`;
      }
      dirs.forEach(d => {
        html += `<button type="button" class="dir-picker-item" data-dp-go="${escapeHtml(d.path)}">${iconSvg('folder')}<span>${escapeHtml(d.name)}</span>${iconSvg('chevron-right', 'dp-arrow')}</button>`;
      });
      if (!html) {
        html = '<div class="dir-picker-empty">此目录下没有子文件夹</div>';
      } else if (dirs.length === 0 && pickerPath) {
        html += '<div class="dir-picker-empty">没有更多子文件夹</div>';
      }
      if (listEl) {
        listEl.innerHTML = html;
        listEl.querySelectorAll('[data-dp-go]').forEach(btn => {
          btn.addEventListener('click', () => loadDir(btn.dataset.dpGo || ''));
        });
      }
      updateStatus();
    } catch (e) {
      if (seq !== pickerSeq || !isModalOpen()) return;
      pickerWritable = false;
      if (mkdirWrap) mkdirWrap.style.display = 'none';
      if (listEl) listEl.innerHTML = `<div class="dir-picker-empty dir-picker-err">${iconSvg('alert-circle')} ${escapeHtml(e.message)}</div>`;
      if (statusEl) {
        statusEl.className = 'dir-picker-status warn';
        statusEl.textContent = '无法读取该目录';
      }
      if (okBtn) okBtn.disabled = true;
    }
  };

  const doQuickMkdir = async () => {
    if (!mkdirInput) return;
    const name = mkdirInput.value.trim();
    if (!name) {
      showModalInputError(mkdirInput, '文件夹名称不能为空');
      return;
    }
    if (mkdirOk) mkdirOk.disabled = true;
    try {
      await API.mkdir(pickerPath, name);
      showToast('文件夹已创建', 'success');
      setMkdirVisible(false);
      await loadDir(pickerPath);
    } catch (e) {
      showToast('创建文件夹失败: ' + e.message, 'error');
    } finally {
      if (mkdirOk) mkdirOk.disabled = false;
    }
  };

  mkdirToggle?.addEventListener('click', () => setMkdirVisible(true));
  mkdirCancel?.addEventListener('click', () => setMkdirVisible(false));
  mkdirOk?.addEventListener('click', doQuickMkdir);
  mkdirInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      doQuickMkdir();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setMkdirVisible(false);
    }
  });

  loadDir(pickerPath);
}

function showMoveModal(target, onDone = null) {
  const items = Array.isArray(target) ? target.filter(Boolean) : (target ? [target] : []);
  if (!items.length) return;
  const title = items.length > 1 ? `移动 ${items.length} 项` : `移动 "${items[0].name}"`;
  const excludePaths = items.filter(it => it.isDir).map(it => it.path);
  showDirectoryPickerModal({
    title,
    initialPath: currentPath,
    okText: '移动到此处',
    requireWritable: true,
    allowRoot: true,
    excludePaths,
    checkMovable: (destDir) => computeMovable(items, destDir).length > 0,
    onConfirm: async (destDir) => {
      const movable = computeMovable(items, destDir);
      if (!movable.length) return;
      let failed = 0;
      let moved = 0;
      for (const it of movable) {
        const destPath = (destDir ? destDir + '/' : '') + it.name;
        try {
          await API.moveFile(it.path, destPath);
          moved++;
        } catch (e) {
          failed++;
        }
      }
      clearSelection();
      hideModal();
      if (typeof onDone === 'function') {
        onDone(destDir, moved, failed);
      } else {
        loadFiles(currentPath);
      }
      if (failed) showToast(`${failed} 项移动失败`, 'error');
      else showToast(`已移动 ${moved} 项`, 'success');
    },
  });
}

function showDeleteConfirm(file, onDone = null) {
  const trash = isTrashEnabled();
  const warnMsg = trash
    ? (file.isDir ? '该文件夹及其所有内容将移入回收站，可由管理员恢复。' : '将移入回收站，可由管理员恢复。')
    : (file.isDir ? '该文件夹及其所有内容将永久删除且不可恢复！' : '将永久删除且不可恢复！');
  showModal('删除', `
    <p class="confirm-msg">确定要删除 "${escapeHtml(file.name)}" 吗？</p>
    <p class="${trash ? 'confirm-note' : 'confirm-warn'}">${warnMsg}</p>
  `, async () => {
    try {
      await API.deleteFile(file.path);
      hideModal();
      showToast(trash ? '已移入回收站' : '已删除', 'success');
      if (typeof onDone === 'function') onDone();
      else loadFiles(currentPath);
    } catch (e) {
      showToast('删除失败: ' + e.message, 'error');
    }
  }, { okText: '删除', danger: true });
}

// ── New folder / file ──

function showMkdirModal() {
  showModal('新建文件夹', `
    <label>文件夹名称:</label>
    <input type="text" id="mkdir-input" placeholder="新文件夹">
  `, async () => {
    const input = document.getElementById('mkdir-input');
    const name = input.value.trim();
    if (!name) {
      showModalInputError(input, '文件夹名称不能为空');
      return;
    }
    try {
      await API.mkdir(currentPath, name);
      hideModal();
      showToast('文件夹已创建', 'success');
      loadFiles(currentPath);
    } catch (e) {
      showToast('创建文件夹失败: ' + e.message, 'error');
    }
  });
}

function showNewFileModal() {
  showModal('新建文本文件', `
    <label>文件名称:</label>
    <input type="text" id="new-file-input" placeholder="notes.md" autocomplete="off">
    <label class="modal-checkbox">
      <input type="checkbox" id="new-file-edit" checked>
      <span>创建后立即在线编辑</span>
    </label>
  `, async () => {
    const input = document.getElementById('new-file-input');
    const name = input ? input.value.trim() : '';
    const autoEdit = !!document.getElementById('new-file-edit')?.checked;
    if (!name) {
      showModalInputError(input, '文件名不能为空');
      return;
    }
    try {
      const res = await API.createFile(currentPath, name, '');
      hideModal();
      showToast('文件已创建', 'success');
      if (autoEdit) {
        openFileDetail({ path: res.path, name: res.name }, false, { autoEdit: true });
      } else {
        loadFiles(currentPath);
      }
    } catch (e) {
      if (e && (e.status === 409 || e.status === 400)) {
        showModalInputError(input, e.message);
      } else {
        showToast('创建文件失败: ' + e.message, 'error');
      }
    }
  }, { okText: '创建' });
}

// ── Drag and drop ──

function setupDragDrop() {
  const overlay = document.getElementById('drag-overlay');
  let externalDragDepth = 0;

  document.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    if (!currentWritable || currentView === 'file') return;
    externalDragDepth++;
    overlay.classList.add('visible');
  });

  document.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
  });

  document.addEventListener('dragleave', (e) => {
    if (externalDragDepth > 0) externalDragDepth--;
    if (externalDragDepth === 0 || e.relatedTarget === null) {
      externalDragDepth = 0;
      overlay.classList.remove('visible');
    }
  });

  document.addEventListener('drop', (e) => {
    externalDragDepth = 0;
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    overlay.classList.remove('visible');
    if (!currentWritable || currentView === 'file') return;
    const dt = e.dataTransfer;
    if (dt && (dt.files.length || (dt.items && dt.items.length))) {
      collectDropItems(dt).then(handleUpload);
    }
  });
}

// Flatten a DataTransfer into upload items, descending into dropped folders
// (via webkitGetAsEntry) so the directory structure is preserved.
async function collectDropItems(dt) {
  const items = [];
  if (dt.items && dt.items.length) {
    const entries = [];
    for (const item of dt.items) {
      if (item.kind !== 'file') continue;
      // Prefer the entry API (preserves folder structure); if it is unavailable
      // or returns null, fall back to getAsFile() so the file is never dropped.
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) {
        entries.push(entry);
      } else {
        const f = item.getAsFile();
        if (f) items.push({ file: f, relPath: f.name });
      }
    }
    for (const entry of entries) {
      await traverseEntry(entry, '', items);
    }
  } else {
    for (const f of dt.files) items.push({ file: f, relPath: f.name });
  }
  return items;
}

async function traverseEntry(entry, base, out) {
  if (!entry) return;
  if (entry.isFile) {
    await new Promise((resolve, reject) => {
      entry.file((file) => {
        out.push({ file, relPath: base ? base + '/' + file.name : file.name });
        resolve();
      }, reject);
    });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const children = await new Promise((resolve, reject) => {
      const all = [];
      const readBatch = () => {
        reader.readEntries((batch) => {
          if (!batch.length) resolve(all);
          else { all.push(...batch); readBatch(); }
        }, reject);
      };
      readBatch();
    });
    const childBase = base ? base + '/' + entry.name : entry.name;
    for (const child of children) {
      await traverseEntry(child, childBase, out);
    }
  }
}

// ── Drag & drop to MOVE files/folders ──
//
// Dragging an existing row lets you move it into another folder by dropping
// it onto a folder row (the highlighted drop target) or onto an ancestor in
// the breadcrumb path nav (never "Home"). This is separate from setupDragDrop,
// which handles dropping files from the OS/another app as an UPLOAD.
// `dragSource` (set on dragstart) identifies an internal move; external drags
// carry `Files` in dataTransfer.types and are left to the upload handler.
//
// UX rules:
// - On desktop, rows are directly draggable when writable (pointerdown on
//   action buttons or checkboxes blocks accidental drag initiation); on touch,
//   a long-press lifts the row to drag (or opens the context menu if read-only).
// - A folder cannot be dropped onto itself or any of its own subfolders
//   (isValidDropTargetDir), and hovering a valid folder for AUTO_ENTER_MS
//   auto-navigates into it.

let dragSource = null; // { path, name, isDir } of the row currently being dragged
let dragPayload = [];  // snapshot of entries being moved
let touchGhostEl = null;
let dragBlockedByControl = false;

// True while the pointer is over a move drop target, used to skip clearing
// the highlight when dragleave fires between children inside the list.
let dropDepth = 0;

// Auto-enter: while dragging, hovering a valid folder for AUTO_ENTER_MS
// navigates into it (like Windows Explorer / macOS).
const AUTO_ENTER_MS = 800;
let hoverDirPath = null;
let autoEnterTimer = null;

function clearAutoEnter() {
  clearTimeout(autoEnterTimer);
  autoEnterTimer = null;
  hoverDirPath = null;
  document.querySelectorAll('.drop-entering').forEach(el => el.classList.remove('drop-entering'));
}

function isInternalMove(e) {
  if (!dragSource) return false;
  const dt = e.dataTransfer;
  if (dt && dt.types) {
    // If the OS/another app is dragging files, that's an upload, not a move.
    if (Array.from(dt.types).includes('Files')) return false;
  }
  return true;
}

// The entries carried by the current drag: snapshot from dragstart/touch lift.
function draggedItems() {
  if (dragPayload.length) return dragPayload;
  return dragSource ? [dragSource] : [];
}

// Which of the dragged items may legally move into `destDir`: not a no-op
// (same location), and a folder never into itself or its own subfolder.
// Invalid ones are skipped at drop time instead of blocking the whole move.
function movableItems(destDir) {
  return computeMovable(draggedItems(), destDir);
}

// Whether `destDir` accepts the current drag (at least one movable item).
function isValidDropTargetDir(destDir) {
  if (!dragSource) return false;
  return movableItems(destDir).length > 0;
}

function clearDropTargets() {
  dropDepth = 0;
  const list = document.getElementById('file-list');
  if (list) list.classList.remove('drop-current');
  document.querySelectorAll('.file-row.drop-target, #path-nav a.drop-target')
    .forEach(el => el.classList.remove('drop-target'));
  document.querySelectorAll('.drop-entering')
    .forEach(el => el.classList.remove('drop-entering'));
}

// Resolve the drop target under a client point (shared by the mouse dragover
// path and the touch-drag path):
// - a folder row → move into that folder;
// - a breadcrumb ancestor link (never Home) → move into that folder;
// - otherwise the blank area of the current directory (move into currentPath).
function dropTargetFromPoint(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el || !el.closest) return { kind: 'none' };
  const dirRow = el.closest('.file-row.dir');
  if (dirRow && isValidDropTargetDir(dirRow.dataset.path)) {
    return { kind: 'dir', path: dirRow.dataset.path, el: dirRow };
  }
  const navLink = el.closest('#path-nav a[data-path]');
  if (navLink) {
    const dest = navLink.dataset.path || '';
    if (dest !== '' && isValidDropTargetDir(dest)) {
      return { kind: 'dir', path: dest, el: navLink };
    }
  }
  // The list background is a valid drop area for the current directory even
  // when the destination is effectively a no-op (same directory): it should
  // accept the release and simply do nothing instead of rejecting the drop.
  if (currentPath !== null && currentPath !== undefined) {
    return { kind: 'current', path: currentPath, el: null };
  }
  return { kind: 'none' };
}

// Highlight the current drop target (folder row / breadcrumb link, or the
// blank area of the current directory).
function applyTargetHighlight(t) {
  const list = document.getElementById('file-list');
  if (list) list.classList.remove('drop-current');
  document.querySelectorAll('.file-row.drop-target, #path-nav a.drop-target')
    .forEach(el => el.classList.remove('drop-target'));
  if (!t) return;
  if (t.kind === 'dir' && t.el) {
    t.el.classList.add('drop-target');
  } else if (t.kind === 'current' && movableItems(currentPath).length > 0) {
    if (list) list.classList.add('drop-current');
  }
}

// Auto-enter: hovering a valid folder (a row or a breadcrumb link) for
// AUTO_ENTER_MS navigates into it. Passing null cancels any pending timer.
function armAutoEnter(path, el) {
  if (path === hoverDirPath) return;
  clearAutoEnter();
  hoverDirPath = path;
  if (!path || !el) return;
  el.classList.add('drop-entering');
  autoEnterTimer = setTimeout(() => {
    autoEnterTimer = null;
    if (dragSource && hoverDirPath === path && el && document.body.contains(el)) {
      clearAutoEnter();
      navigate(path);
    }
  }, AUTO_ENTER_MS);
}

function setupMoveDragDrop() {
  const el = document.getElementById('file-list');
  if (!el) return;

  // Shared dragover: resolve the target under the pointer, highlight it and
  // auto-enter folders when hovered. Used by the file list AND the breadcrumb.
  const onDragOver = (e) => {
    if (!isInternalMove(e)) return;
    const t = dropTargetFromPoint(e.clientX, e.clientY);
    armAutoEnter(t.kind === 'dir' ? t.path : null, t.el);
    if (t.kind === 'none') {
      clearDropTargets();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    applyTargetHighlight(t);
  };

  el.addEventListener('dragenter', (e) => {
    if (!isInternalMove(e)) return;
    e.preventDefault();
    dropDepth++;
    applyTargetHighlight(dropTargetFromPoint(e.clientX, e.clientY));
  });

  el.addEventListener('dragover', onDragOver);

  el.addEventListener('dragleave', (e) => {
    if (!isInternalMove(e)) return;
    // Moving between children inside the list must not clear the highlight
    // (relatedTarget is still within the list).
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    dropDepth = Math.max(0, dropDepth - 1);
    if (dropDepth === 0) {
      clearDropTargets();
      clearAutoEnter();
    }
  });

  el.addEventListener('drop', (e) => {
    dropDepth = 0;
    if (!isInternalMove(e)) return;
    const t = dropTargetFromPoint(e.clientX, e.clientY);
    clearDropTargets();
    clearAutoEnter();
    if (t.kind === 'none') return; // folder onto itself/its child, or nothing
    e.preventDefault();
    e.stopPropagation();
    performMove(t.path);
  });

  // Breadcrumb path nav: dragging onto an ancestor link moves into that
  // folder, and hovering one auto-enters it too. "Home" (data-path="") is
  // never a target — dropTargetFromPoint rejects it.
  const nav = document.getElementById('path-nav');
  if (nav) {
    nav.addEventListener('dragenter', (e) => {
      if (!isInternalMove(e)) return;
      e.preventDefault();
    });
    nav.addEventListener('dragover', onDragOver);
    nav.addEventListener('dragleave', (e) => {
      if (!isInternalMove(e)) return;
      if (e.relatedTarget && nav.contains(e.relatedTarget)) return;
      clearDropTargets();
      clearAutoEnter();
    });
    nav.addEventListener('drop', (e) => {
      if (!isInternalMove(e)) return;
      const t = dropTargetFromPoint(e.clientX, e.clientY);
      clearDropTargets();
      clearAutoEnter();
      if (t.kind === 'none') return;
      e.preventDefault();
      e.stopPropagation();
      performMove(t.path);
    });
  }
}

async function performMove(destDir) {
  const items = movableItems(destDir);
  dragSource = null;
  dragPayload = [];
  clearDropTargets();
  clearAutoEnter();
  if (!items.length) return;
  let failed = 0;
  for (const it of items) {
    const destPath = (destDir ? destDir + '/' : '') + it.name;
    try {
      await API.moveFile(it.path, destPath);
    } catch (e) {
      failed++;
    }
  }
  // Whatever moved out of this directory is gone from the listing; the
  // selection no longer matches the fresh listing either.
  clearSelection();
  loadFiles(currentPath);
  if (failed) showToast(`${failed} 项移动失败`, 'error');
  else showToast(`已移动 ${items.length} 项`, 'success');
}

// ── File page view (clicking a file opens a PAGE, like entering a folder) ──
//
// Clicking a file renders metadata + inline preview + actions into the MAIN
// area — never a modal — with the breadcrumb treating the file as the leaf
// and a 返回 button back to the listing. Images/video/audio stream from the
// raw endpoint (session-cookie auth in normal mode, the share token in share
// mode); small text files load their content and can be edited online when
// the user holds write permission. Real paths never appear here — the
// display path is resolved server-side, exactly like every other operation.
// The view is addressable via `#file/<encoded path>`, so browser back/forward
// and deep links work exactly like directory navigation.

async function openFileDetail(file, fromHash = false, opts = {}) {
  const seq = ++navSeq;
  const path = file.path;
  if (!fromHash) setHashForFile(path);
  // The listing context becomes the file's parent directory: 返回 reloads it.
  if (currentView === 'list' && listRenderedPath !== null) {
    scrollPositions.set(listRenderedPath, window.scrollY);
  }
  currentPath = path.split('/').slice(0, -1).join('/');
  currentView = 'file';
  currentFilePath = path;
  editorDirty = false;
  updateToolbar();
  // Any multi-selection belonged to the listing we just left.
  clearSelection();
  const summaryEl = document.getElementById('list-summary');
  if (summaryEl) summaryEl.textContent = '';
  const el = document.getElementById('file-list');
  // Stop any running media stream immediately before fetching the next file.
  teardownMediaPreviews(el);
  const refreshBtn = document.getElementById('btn-refresh');
  if (refreshBtn) refreshBtn.classList.add('is-spinning');
  const hasContent = !!el.querySelector('.file-row, .empty, .file-view');
  let loadingTimer = null;
  if (hasContent) {
    el.classList.add('is-loading');
    loadingTimer = setTimeout(() => {
      if (seq === navSeq) {
        setFileListHtml(el, `<div class="loading">${iconSvg('refresh-cw', 'spin')}<span>加载中...</span></div>`);
      }
    }, 180);
  } else {
    setFileListHtml(el, `<div class="loading">${iconSvg('refresh-cw', 'spin')}<span>加载中...</span></div>`);
  }
  const finishLoading = () => {
    if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
    el.classList.remove('is-loading');
    if (refreshBtn) refreshBtn.classList.remove('is-spinning');
  };
  updateFileNav(path);
  let detail;
  try {
    detail = await API.getFileDetail(path);
    if (seq !== navSeq) return;
    finishLoading();
  } catch (e) {
    if (seq !== navSeq) return;
    finishLoading();
    setFileListHtml(el, `
      <div class="file-view">
        <div class="file-view-head">
          <button class="btn btn-sm" id="fv-back">${iconSvg('corner-up-left')}<span>返回</span></button>
          <span class="file-view-title">${iconSvg('alert-circle')}<span>加载失败</span></span>
        </div>
        <div class="file-detail-empty">${iconSvg('alert-circle')}<span>${escapeHtml(e.message)}</span></div>
      </div>`);
    const back = document.getElementById('fv-back');
    if (back) back.onclick = () => navigate(currentPath, { restoreScroll: true });
    return;
  }
  renderFileDetail(detail);
  if (opts.autoEdit && detail.is_text && detail.content != null && detail.writable) {
    enterTextEditMode(detail);
  }
}

// Breadcrumb for the file page: ancestor directories link back into the
// listing; the file itself is the (non-link) leaf.
function updateFileNav(path) {
  const nav = document.getElementById('path-nav');
  const parts = path.split('/').filter(Boolean);
  let html = '<a href="#" data-path="">' + iconSvg('home') + ' 主页</a>';
  if (parts.length > 0) html += '<span class="sep">/</span>';
  let cumulative = '';
  parts.forEach((p, i) => {
    cumulative += (i > 0 ? '/' : '') + p;
    if (i === parts.length - 1) {
      html += `<span class="cur">${escapeHtml(p)}</span>`;
    } else {
      html += `<a href="#" data-path="${escapeHtml(cumulative)}">${escapeHtml(p)}</a><span class="sep">/</span>`;
    }
  });
  nav.innerHTML = html;
  nav.querySelectorAll('a').forEach(a => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(a.dataset.path);
    });
  });
}

function previewHtmlFor(detail) {
  const mime = detail.mime_type || '';
  const isImage = mime.startsWith('image/') && mime !== 'image/svg+xml';
  const isVideo = mime.startsWith('video/');
  const isAudio = mime.startsWith('audio/');
  const src = escapeHtml(API.rawUrl(detail.path));

  if (detail.is_text && detail.content != null) {
    const lineCount = detail.content.length === 0 ? 0 : detail.content.split(/\r\n|\r|\n/).length;
    return `
      <div class="text-preview-bar">
        <span class="text-preview-info">${lineCount} 行 · ${formatSize(detail.size)}</span>
        <button type="button" class="btn btn-sm" id="detail-copy-text">${iconSvg('copy')}<span>复制全文</span></button>
      </div>
      <pre class="text-preview">${escapeHtml(detail.content)}</pre>`;
  }
  if (detail.is_text && detail.truncated) {
    return `<div class="file-detail-empty">${iconSvg('file-text')} 文本文件过大 — 请下载后查看</div>`;
  }
  if (isImage) {
    return `<div class="media-preview"><img src="${src}" alt="${escapeHtml(detail.name)}" loading="lazy"></div>`;
  }
  if (isVideo) {
    return `<div class="media-preview"><video controls preload="metadata" src="${src}"></video></div>`;
  }
  if (isAudio) {
    return `<div class="media-preview"><audio controls src="${src}"></audio></div>`;
  }
  return `<div class="file-detail-empty">${fileIcon(detail.name)} 此文件类型暂不支持在线预览</div>`;
}

function renderFileDetail(detail) {
  editorDirty = false;
  const el = document.getElementById('file-list');
  const meta = `
    <div class="file-detail-meta">
      <div class="meta-row"><span class="meta-label">大小</span><span>${formatSize(detail.size)}</span></div>
      <div class="meta-row"><span class="meta-label">修改时间</span><span>${escapeHtml(detail.modified) || '—'}</span></div>
      <div class="meta-row"><span class="meta-label">类型</span><span title="${escapeHtml(detail.mime_type)}">${escapeHtml(detail.mime_type)}</span></div>
      <div class="meta-row"><span class="meta-label">路径</span><span class="meta-path" title="${escapeHtml(detail.path)}">${escapeHtml(detail.path)}</span></div>
    </div>`;

  const siblings = getSortedFileSiblings();
  const sibIdx = siblings.findIndex(s => s.path === detail.path);
  const sibNavHtml = (siblings.length > 1 && sibIdx >= 0) ? `
    <div class="file-view-nav">
      <button class="btn btn-sm btn-icon" id="fv-prev" title="上一个文件 (←)" aria-label="上一个文件"${sibIdx === 0 ? ' disabled' : ''}>${iconSvg('chevron-left')}</button>
      <span class="file-view-pos">${sibIdx + 1} / ${siblings.length}</span>
      <button class="btn btn-sm btn-icon" id="fv-next" title="下一个文件 (→)" aria-label="下一个文件"${sibIdx === siblings.length - 1 ? ' disabled' : ''}>${iconSvg('chevron-right')}</button>
    </div>` : '';

  const editable = detail.is_text && detail.content != null && detail.writable;
  const canManage = !SHARE && !!detail.writable;
  const actions = `
    <div class="file-detail-actions">
      <button class="btn" id="detail-download">${iconSvg('download')} 下载</button>
      ${SHARE ? '' : `<button class="btn" id="detail-share">${iconSvg('share-2')} 分享</button>`}
      ${canManage ? `<button class="btn" id="detail-rename">${iconSvg('edit-2')} 重命名</button>` : ''}
      ${canManage ? `<button class="btn" id="detail-move">${iconSvg('corner-up-right')} 移动</button>` : ''}
      ${canManage ? `<button class="btn btn-danger" id="detail-delete">${iconSvg('trash-2')} 删除</button>` : ''}
      ${editable ? `<button class="btn btn-primary" id="detail-edit">${iconSvg('pen-tool')} 在线编辑</button>` : ''}
    </div>`;

  setFileListHtml(el, `
    <div class="file-view">
      <div class="file-view-head">
        <button class="btn btn-sm" id="fv-back">${iconSvg('corner-up-left')} 返回</button>
        <span class="file-view-title">${fileIcon(detail.name)} ${escapeHtml(detail.name)}</span>
        ${sibNavHtml}
      </div>
      <div class="file-detail">${meta}<div class="file-detail-preview">${previewHtmlFor(detail)}</div>${actions}</div>
    </div>`);

  document.getElementById('fv-back').onclick = () => navigate(currentPath, { restoreScroll: true });
  const prevBtn = document.getElementById('fv-prev');
  if (prevBtn) prevBtn.onclick = () => navigateSiblingFile(-1);
  const nextBtn = document.getElementById('fv-next');
  if (nextBtn) nextBtn.onclick = () => navigateSiblingFile(1);

  const copyTextBtn = document.getElementById('detail-copy-text');
  if (copyTextBtn) {
    copyTextBtn.onclick = () => copyText(detail.content, copyTextBtn, '已复制全文');
  }

  const previewImg = el.querySelector('.media-preview img');
  if (previewImg) {
    const appendMeta = () => {
      if (!previewImg.naturalWidth) return;
      const box = previewImg.closest('.media-preview');
      if (!box || box.querySelector('.media-meta')) return;
      const cap = document.createElement('div');
      cap.className = 'media-meta';
      cap.textContent = `${previewImg.naturalWidth} × ${previewImg.naturalHeight} px · 点击切换原始尺寸`;
      box.appendChild(cap);
    };
    if (previewImg.complete) {
      previewImg.classList.add('loaded');
      appendMeta();
    } else {
      const markLoaded = () => {
        previewImg.classList.add('loaded');
        appendMeta();
      };
      previewImg.addEventListener('load', markLoaded, { once: true });
      previewImg.addEventListener('error', () => previewImg.classList.add('loaded'), { once: true });
    }
    previewImg.addEventListener('click', () => previewImg.classList.toggle('zoomed'));
  }

  document.getElementById('detail-download').onclick = () => downloadFile(detail.path, detail.name, detail.size);
  const shareBtn = document.getElementById('detail-share');
  if (shareBtn) shareBtn.onclick = () =>
    showShareModal([{ path: detail.path, name: detail.name, isDir: false }]);
  const renameBtn = document.getElementById('detail-rename');
  if (renameBtn) renameBtn.onclick = () => confirmLeaveDirtyEditor(() => {
    showRenameModal({ path: detail.path, name: detail.name, isDir: false }, (newPath, newName) => {
      openFileDetail({ path: newPath, name: newName });
    });
  });
  const moveBtn = document.getElementById('detail-move');
  if (moveBtn) moveBtn.onclick = () => confirmLeaveDirtyEditor(() => {
    showMoveModal([{ path: detail.path, name: detail.name, isDir: false }], () => {
      navigate(currentPath);
    });
  });
  const deleteBtn = document.getElementById('detail-delete');
  if (deleteBtn) deleteBtn.onclick = () => confirmLeaveDirtyEditor(() => {
    showDeleteConfirm({ path: detail.path, name: detail.name, isDir: false }, () => {
      navigate(currentPath);
    });
  });
  const editBtn = document.getElementById('detail-edit');
  if (editBtn) editBtn.onclick = () => enterTextEditMode(detail);
}

// Swap the preview for a textarea. `detail.content` is kept in sync so
// Cancel simply re-renders the (unmodified) preview, and Ctrl+S saves.
function enterTextEditMode(detail) {
  const container = document.querySelector('.file-view .file-detail-preview');
  if (!container) return;
  container.innerHTML = `
    <textarea id="text-editor" class="text-editor" spellcheck="false" wrap="off"></textarea>
    <div class="editor-actions">
      <span id="editor-status" class="editor-status">Ctrl+S 保存</span>
      <div class="editor-btns">
        <button class="btn" id="edit-cancel">取消</button>
        <button class="btn btn-primary" id="edit-save">${iconSvg('check')}<span>保存</span></button>
      </div>
    </div>`;

  const ta = document.getElementById('text-editor');
  const statusEl = document.getElementById('editor-status');
  ta.value = detail.content;
  editorDirty = false;

  const syncEditorStatus = () => {
    editorDirty = ta.value !== detail.content;
    if (statusEl) {
      statusEl.textContent = editorDirty ? '• 未保存 (Ctrl+S)' : 'Ctrl+S 保存';
      statusEl.classList.toggle('dirty', editorDirty);
      statusEl.classList.remove('saved');
    }
  };

  ta.addEventListener('input', syncEditorStatus);
  ta.addEventListener('keydown', (e) => {
    // Ctrl/Cmd+S saves without leaving the editor.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save({ stay: true });
      return;
    }
    // Tab indents 2 spaces; Shift+Tab removes up to 2 leading spaces on the current line.
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart, t = ta.selectionEnd;
      if (e.shiftKey) {
        const lineStart = ta.value.lastIndexOf('\n', s - 1) + 1;
        const linePrefix = ta.value.slice(lineStart, lineStart + 2);
        const remove = linePrefix.startsWith('  ') ? 2 : (linePrefix.startsWith(' ') ? 1 : 0);
        if (remove > 0) {
          ta.value = ta.value.slice(0, lineStart) + ta.value.slice(lineStart + remove);
          ta.selectionStart = Math.max(lineStart, s - remove);
          ta.selectionEnd = Math.max(lineStart, t - remove);
          syncEditorStatus();
        }
      } else {
        ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(t);
        ta.selectionStart = ta.selectionEnd = s + 2;
        syncEditorStatus();
      }
    }
  });
  ta.focus();

  document.getElementById('edit-cancel').onclick = () =>
    confirmLeaveDirtyEditor(() => renderFileDetail(detail));
  document.getElementById('edit-save').onclick = () => save({ stay: false });

  async function save(opts = { stay: false }) {
    const btn = document.getElementById('edit-save');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '保存中...';
    }
    try {
      await API.saveFileContent(detail.path, ta.value);
      detail.content = ta.value;
      editorDirty = false;
      showToast('已保存', 'success');
      if (opts.stay) {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `${iconSvg('check')}<span>保存</span>`;
        }
        if (statusEl) {
          statusEl.textContent = '✓ 已保存';
          statusEl.classList.remove('dirty');
          statusEl.classList.add('saved');
        }
      } else {
        renderFileDetail(detail);
      }
    } catch (e) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${iconSvg('check')}<span>保存</span>`;
      }
      showToast('保存失败: ' + e.message, 'error');
    }
  }
}

// ── Share links（分享）──
//
// Creates a temporary, no-login link (`/s/{token}`) for file(s)/folder(s)
// the user can read. One item shares that file/folder directly; several
// items create a "virtual root" collection whose landing page lists them.
// The server stores the token → path mapping, so real paths never appear in
// the URL; receivers need no account until the link expires.
function showShareModal(items) {
  if (!currentUser) { showToast('请先登录', 'error'); return; }
  const arr = Array.isArray(items) ? items : [items];
  if (!arr.length) return;
  const multi = arr.length > 1;
  const title = multi ? `分享 ${arr.length} 项` : `分享 "${arr[0].name}"`;

  // Mint a share link with the TTL currently chosen in the modal and reveal
  // the copyable URL. Reused by the OK button (首次) and the "重新生成"
  // button afterwards.
  async function generateShareLink() {
    const ttlSelect = document.getElementById('share-ttl');
    let ttl = 0;
    if (ttlSelect && ttlSelect.value === 'custom') {
      const valInput = document.getElementById('share-custom-val');
      const unitSelect = document.getElementById('share-custom-unit');
      const val = parseInt(valInput ? valInput.value : '', 10);
      const unit = parseInt(unitSelect ? unitSelect.value : '86400', 10) || 86400;
      if (!Number.isFinite(val) || val < 1) {
        showModalInputError(valInput, '请输入大于 0 的整数');
        return;
      }
      ttl = Math.max(1, val) * unit;
    } else {
      ttl = parseInt(ttlSelect ? ttlSelect.value : '0', 10) || 0;
    }
    const okBtn = document.getElementById('modal-ok');
    okBtn.disabled = true;
    try {
      const resp = await API.createShare(arr.map(i => i.path), ttl);
      // ONESHARE_BASE is the CANONICAL app prefix (api.js rewrites it to the
      // share-prefixed base when running inside a share URL — sharing from a
      // share page would otherwise build /s/<old>/s/<new>).
      const url = `${location.origin}${ONESHARE_BASE}/s/${resp.token}`;
      const result = document.getElementById('share-result');
      if (result) {
        result.style.display = 'flex';
        const input = document.getElementById('share-url');
        input.value = url;
        document.getElementById('share-copy').onclick = (e) => copyText(url, e.currentTarget);
        const openBtn = document.getElementById('share-open');
        if (openBtn) openBtn.onclick = () => window.open(url, '_blank', 'noopener,noreferrer');
        input.focus();
        input.select();
      }
      okBtn.textContent = '重新生成';
      okBtn.disabled = false;
    } catch (e) {
      okBtn.disabled = false;
      showToast('创建分享链接失败: ' + e.message, 'error');
    }
  }

  const note = multi
    ? `<p class="share-note">将创建一个包含 ${arr.length} 个项目的分享页面：接收者无需登录即可浏览并下载其中的文件。</p>`
    : arr[0].isDir
      ? '<p class="share-note">将分享整个文件夹：接收者无需登录即可浏览并下载其中的文件。</p>'
      : '<p class="share-note">生成的链接无需登录即可访问。</p>';

  showModal(title, `
    <div class="share-form">
      <label>有效期:
        <select id="share-ttl">
          <option value="3600">1 小时</option>
          <option value="86400">1 天</option>
          <option value="604800" selected>7 天</option>
          <option value="2592000">30 天</option>
          <option value="0">永久有效</option>
          <option value="custom">自定义…</option>
        </select>
      </label>
      <div id="share-custom-wrap" class="share-ttl-custom" style="display:none">
        <input type="number" id="share-custom-val" min="1" max="3650" value="3">
        <select id="share-custom-unit">
          <option value="3600">小时</option>
          <option value="86400" selected>天</option>
        </select>
      </div>
      ${note}
      <div id="share-result" class="share-result" style="display:none">
        <input type="text" id="share-url" readonly>
        <button class="btn btn-sm" id="share-copy" title="复制链接">${iconSvg('copy')}<span>复制</span></button>
        <button class="btn btn-sm" id="share-open" title="新标签打开">${iconSvg('globe')}</button>
      </div>
    </div>
  `, async () => {
    await generateShareLink();
  }, { okText: '生成链接' });

  const ttlEl = document.getElementById('share-ttl');
  const customWrap = document.getElementById('share-custom-wrap');
  ttlEl?.addEventListener('change', () => {
    if (customWrap) customWrap.style.display = ttlEl.value === 'custom' ? 'flex' : 'none';
  });
}

// ── Share management（我的分享）──
// Regular users see and revoke their OWN links; admins see everyone's (the
// server filters, the creator column disambiguates).
async function showSharesModal() {
  if (!currentUser) { showToast('请先登录', 'error'); return; }
  showModal(currentUser.is_admin ? '分享管理（全部用户）' : '我的分享',
    `<div class="shares-empty">${iconSvg('refresh-cw', 'spin')} 加载中...</div>`, null, { wide: true, hideFooter: true });

  let shares;
  try {
    shares = await API.listShares();
  } catch (e) {
    document.getElementById('modal-body').innerHTML =
      `<div class="shares-empty">${iconSvg('alert-circle')} 加载失败: ${escapeHtml(e.message)}</div>`;
    return;
  }

  const body = document.getElementById('modal-body');
  if (!shares.length) {
    body.innerHTML = '<div class="shares-empty">还没有创建任何分享链接</div>';
    return;
  }

  body.innerHTML = `
    <div class="shares-search-bar">
      <input type="text" id="shares-search" class="admin-search" placeholder="筛选分享名称 / 路径 / 创建者…" style="max-width:none;width:100%">
    </div>
    <div class="shares-list">
      ${shares.map(s => {
        const sharePath = `${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`;
        const hasItems = s.items && s.items.length > 0;
        const contentTitle = hasItems
          ? `${s.name} · ${s.items.map(i => i.name + (i.is_dir ? '/' : '')).join('、')}`
          : s.name;
        const contentHtml = hasItems
          ? `${iconSvg('share-2')} ${escapeHtml(s.name)} · ${s.items.map(i => escapeHtml(i.name) + (i.is_dir ? '/' : '')).join('、')}`
          : `${s.is_dir ? iconSvg('folder') : fileIcon(s.name)} ${escapeHtml(s.name)}`;
        const expiresHtml = s.expires_at
          ? `<span title="${escapeHtml(s.expires_at)}">${escapeHtml(formatRemaining(s.expires_at))}</span>`
          : '<span>永久有效</span>';
        const pathHtml = s.path ? `<span class="share-path" title="${escapeHtml(s.path)}">${escapeHtml(s.path)}</span>` : '';
        return `
        <div class="share-row" data-token="${escapeHtml(s.token)}">
          <div class="share-main">
            <div class="share-name" title="${escapeHtml(contentTitle)}">${contentHtml}</div>
            <div class="share-meta">
              ${currentUser.is_admin ? `<span>${iconSvg('user')} ${escapeHtml(s.creator)}</span>` : ''}
              ${expiresHtml}
              ${pathHtml}
              <a href="${escapeHtml(sharePath)}" target="_blank" rel="noopener noreferrer">${escapeHtml('/s/' + s.token.slice(0, 12))}…</a>
            </div>
          </div>
          <div class="share-actions">
            <button class="btn btn-sm" data-share-copy title="复制链接">${iconSvg('copy')}</button>
            <button class="btn btn-sm" data-share-open title="打开">${iconSvg('globe')}</button>
            <button class="btn btn-sm btn-danger" data-share-revoke title="撤销分享">${iconSvg('trash-2')}</button>
          </div>
        </div>`;
      }).join('')}
    </div>`;

  if (typeof wireSearch === 'function') {
    wireSearch('shares-search', '#modal-body .share-row', { unit: '条分享' });
  }

  body.querySelectorAll('[data-share-copy]').forEach(btn => {
    btn.onclick = () => {
      const row = btn.closest('.share-row');
      const s = shares.find(x => x.token === row.dataset.token);
      if (s) copyText(`${location.origin}${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`, btn);
    };
  });
  body.querySelectorAll('[data-share-open]').forEach(btn => {
    btn.onclick = () => {
      const row = btn.closest('.share-row');
      const s = shares.find(x => x.token === row.dataset.token);
      if (s) window.open(`${ONESHARE_BASE}/s/${encodeURIComponent(s.token)}`, '_blank', 'noopener,noreferrer');
    };
  });
  body.querySelectorAll('[data-share-revoke]').forEach(btn => {
    let confirmTimer = null;
    let armed = false;
    const origHtml = btn.innerHTML;
    btn.onclick = async () => {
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
      try {
        await API.revokeShare(row.dataset.token);
        row.classList.add('removing');
        showToast('分享已撤销', 'success');
        setTimeout(() => {
          row.remove();
          if (!body.querySelector('.share-row')) {
            body.innerHTML = '<div class="shares-empty">还没有创建任何分享链接</div>';
          }
        }, 160);
      } catch (e) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        showToast('撤销失败: ' + e.message, 'error');
      }
    };
  });
}

// Clipboard write with execCommand fallback (http deployments, permissions).
async function copyText(text, btn, toastMsg = '已复制链接') {
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) { /* fall through to execCommand */ }
  if (!ok) {
    const input = document.getElementById('share-url');
    if (input && input.value === text) {
      input.focus();
      input.select();
      ok = document.execCommand('copy');
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
    }
  }
  if (ok) showToast(toastMsg, 'success');
  else showToast('复制失败，请手动复制', 'error');
  if (btn) {
    const old = btn.innerHTML;
    btn.innerHTML = ok ? iconSvg('check') : iconSvg('x');
    setTimeout(() => { btn.innerHTML = old; }, 1500);
  }
}

function showShortcutsModal() {
  const rows = [
    ['/', '聚焦搜索 / 筛选框'],
    ['↑ / ↓', '在文件列表中移动焦点'],
    ['Enter', '打开聚焦的文件或文件夹'],
    ['Space', '选中 / 取消选中聚焦项'],
    ['Ctrl/Cmd + A', '全选 / 取消全选'],
    ['Shift + Click', '连续区间多选'],
    ['F2', '重命名当前选中或聚焦项'],
    ['Delete', '删除选中或聚焦项'],
    ['Backspace / Alt + ←', '返回上一级目录'],
    ['← / →', '预览页切换上/下一个文件'],
    ['Ctrl/Cmd + S', '编辑器中保存（不退出）'],
    ['Tab / Shift + Tab', '编辑器缩进 / 反缩进 2 空格'],
    ['F5', '刷新当前目录或文件'],
    ['Esc', '关闭弹窗/菜单/管理面板，或清除选择/搜索'],
    ['?', '打开此快捷键帮助'],
  ];
  const html = `
    <div class="shortcuts-list">
      ${rows.map(([k, desc]) => `
        <div class="shortcut-row">
          <span class="shortcut-keys">${k.split(' / ').map(p => `<kbd class="kbd">${escapeHtml(p)}</kbd>`).join(' / ')}</span>
          <span class="shortcut-desc">${escapeHtml(desc)}</span>
        </div>`).join('')}
    </div>`;
  showModal('快捷键帮助', html, () => hideModal(), { okText: '知道了' });
}

// ── Modal helpers ──
//
// `opts`:
//   wide       → add the `wide` class (large dialogs, e.g. file preview)
//   hideFooter → hide the OK/Cancel footer (dialogs with their own actions)
//   okText     → custom OK label
let modalHideTimer = null;
let modalLastFocus = null;

function isModalOpen() {
  const overlay = document.getElementById('modal-overlay');
  return !!(overlay && overlay.classList.contains('is-open') && !overlay.classList.contains('is-closing'));
}

function showModalInputError(inputEl, msg) {
  if (!inputEl) return;
  let errEl = inputEl.parentElement?.querySelector('.modal-error');
  if (!errEl) {
    errEl = document.createElement('div');
    errEl.className = 'modal-error';
    inputEl.insertAdjacentElement('afterend', errEl);
  }
  errEl.textContent = msg;
  inputEl.classList.remove('input-shake');
  void inputEl.offsetWidth;
  inputEl.classList.add('input-shake');
  inputEl.focus();
  if (!inputEl._errClearWired) {
    inputEl._errClearWired = true;
    inputEl.addEventListener('input', () => {
      const e = inputEl.parentElement?.querySelector('.modal-error');
      if (e) e.remove();
      inputEl.classList.remove('input-shake');
    });
  }
}

function showModal(title, bodyHtml, onOk, opts = {}) {
  const overlay = document.getElementById('modal-overlay');
  const modal = document.getElementById('modal');
  if (modalHideTimer) {
    clearTimeout(modalHideTimer);
    modalHideTimer = null;
  }
  if (!isModalOpen()) {
    modalLastFocus = document.activeElement;
  }
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  modal.classList.toggle('wide', !!opts.wide);
  document.querySelector('#modal .modal-footer').style.display = opts.hideFooter ? 'none' : 'flex';
  overlay.classList.remove('is-closing');
  overlay.style.display = 'flex';
  overlay.classList.add('is-open');

  const okBtn = document.getElementById('modal-ok');
  const cancelBtn = document.getElementById('modal-cancel');
  const closeBtn = document.getElementById('modal-close');
  okBtn.textContent = opts.okText || '确定';
  okBtn.classList.toggle('btn-danger', !!opts.danger);
  okBtn.classList.toggle('btn-primary', !opts.danger);
  // A previous dialog may have been dismissed while its OK handler was
  // running (share generation, batch delete…); never open a new one with a
  // dead OK button.
  okBtn.disabled = false;

  // Cancel/Close stay wired for the modal's ENTIRE lifetime: an async OK
  // handler must never trap the user in the dialog (they used to be unbound
  // the moment OK was clicked, leaving only the overlay to click).
  cancelBtn.onclick = () => hideModal();
  closeBtn.onclick = () => hideModal();

  // OK handler: no concurrent re-entry (double-click can't run a destructive
  // action twice), and re-armed after a FAILED handler (bad name, network
  // error) so the action can simply be retried. If the handler closes the
  // dialog, the button stays dead — the modal is gone anyway.
  const runOk = async () => {
    okBtn.onclick = null;
    okBtn.disabled = true;
    try {
      if (onOk) await onOk();
    } finally {
      if (isModalOpen()) {
        okBtn.disabled = false;
        okBtn.onclick = runOk;
      }
    }
  };
  okBtn.onclick = runOk;

  // Focus input if present and allow Enter to submit single-input modals.
  const input = document.getElementById('modal-body').querySelector('input:not([readonly])');
  if (input) {
    setTimeout(() => {
      if (!isModalOpen()) return;
      input.focus();
      if (input.type === 'text' && input.id !== 'gm-search') {
        if (typeof opts.selectEnd === 'number' && opts.selectEnd > 0) {
          input.setSelectionRange(0, opts.selectEnd);
        } else {
          input.select();
        }
      }
    }, 60);
    if (input.id !== 'gm-search' && !opts.hideFooter) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (okBtn.onclick) okBtn.onclick();
        }
      });
    }
  } else if (!opts.hideFooter) {
    setTimeout(() => {
      if (!isModalOpen()) return;
      (opts.danger ? cancelBtn : okBtn)?.focus();
    }, 60);
  }
}

function hideModal(immediate = false) {
  const overlay = document.getElementById('modal-overlay');
  if (!overlay) return;
  const okBtn = document.getElementById('modal-ok');
  if (okBtn) okBtn.onclick = null;
  if (modalHideTimer) {
    clearTimeout(modalHideTimer);
    modalHideTimer = null;
  }

  const finishHide = () => {
    overlay.style.display = 'none';
    overlay.classList.remove('is-open', 'is-closing');
    if (okBtn) {
      okBtn.textContent = '确定';
      okBtn.classList.remove('btn-danger');
      okBtn.classList.add('btn-primary');
      okBtn.disabled = false;
    }
    const modal = document.getElementById('modal');
    if (modal) modal.classList.remove('wide');
    const footer = document.querySelector('#modal .modal-footer');
    if (footer) footer.style.display = 'flex';
    if (modalLastFocus && document.contains(modalLastFocus) && typeof modalLastFocus.focus === 'function') {
      try { modalLastFocus.focus(); } catch (e) { /* noop */ }
    }
    modalLastFocus = null;
  };

  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (immediate || reduced || overlay.style.display === 'none') {
    finishHide();
    return;
  }
  overlay.classList.remove('is-open');
  overlay.classList.add('is-closing');
  modalHideTimer = setTimeout(() => {
    modalHideTimer = null;
    finishHide();
  }, 120);
}

// ── Utilities ──

// ── Share mode UI adjustments ──
// A share visitor IS a temporary read-only user (the backend's ShareProxy
// swaps the URL token for their session), so the server already rejects any
// write; here we merely hide the controls that can never succeed, while the
// listing, breadcrumb, file pages, previews and libfw downloads run through
// the exact same code as the normal app.
function applyShareMode() {
  if (!SHARE) return;
  document.body.classList.add('share-mode');
  ['btn-upload', 'btn-upload-folder', 'btn-mkdir', 'btn-new-file', 'btn-my-shares', 'btn-admin'].forEach(id => {
    const b = document.getElementById(id);
    if (b) b.style.display = 'none';
  });
  // Context menu: receivers can only download.
  document.querySelectorAll('#ctx-menu .ctx-item').forEach(item => {
    if (item.dataset.action !== 'download') item.style.display = 'none';
  });
  // Selection bar: batch download stays; share/move/delete need a real account.
  ['sel-share', 'sel-move', 'sel-delete'].forEach(id => {
    const b = document.getElementById(id);
    if (b) b.style.display = 'none';
  });
}

// In share mode the tab title carries the share name (the temporary
// identity's display name); the user-info slot is rendered by auth.js from
// that identity's session (updateUserUI).
function applyShareHeader() {
  if (!SHARE) return;
  const name = currentUser && currentUser.display_name;
  document.title = name ? `共享 - ${name}` : 'OneShare - 共享';
}

function formatSize(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))), units.length - 1);
  return (bytes / Math.pow(1024, i)).toFixed(i > 0 ? 1 : 0) + ' ' + units[i];
}

function fileIcon(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot + 1).toLowerCase() : '';
  const icons = {
    pdf: 'file-text', doc: 'file-text', docx: 'file-text',
    xls: 'file-text', xlsx: 'file-text', ppt: 'file-text', pptx: 'file-text',
    jpg: 'image', jpeg: 'image', png: 'image', gif: 'image', svg: 'image', webp: 'image',
    mp4: 'film', avi: 'film', mkv: 'film', mov: 'film',
    mp3: 'music', wav: 'music', flac: 'music', aac: 'music',
    zip: 'archive', rar: 'archive', tar: 'archive', gz: 'archive', '7z': 'archive',
    txt: 'file-text', md: 'file-text', json: 'file-text', xml: 'file-text',
    yaml: 'file-text', yml: 'file-text', toml: 'file-text',
    js: 'code', ts: 'code', jsx: 'code', tsx: 'code', py: 'code', rs: 'code',
    go: 'code', java: 'code', c: 'code', cpp: 'code',
    html: 'globe', css: 'pen-tool',
  };
  return iconSvg(icons[ext] || 'file');
}

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Downloads go through the libfw SDK (`downloadFile`/`downloadFolder` in
// libfw.js); since libfw-client 0.1.3 the SDK handles both save paths itself
// (File System Access API when available, else a native browser download with
// folders packed into a `.zip`).
