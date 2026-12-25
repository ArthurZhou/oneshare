// Main app entry point
document.addEventListener('DOMContentLoaded', async () => {
  // Swap static `<i data-feather>` placeholders for inline SVG icons
  initIcons();

  // Share visitors hold a REAL temporary session (injected by the backend's
  // ShareProxy from the URL token), so the standard /api/me flow works for
  // them too — they show up as the share identity, read-only.
  await checkAuth();
  if (SHARE) applyShareMode();
  applyShareHeader();

  // Route the initial view from the address bar: '#/<dir>' lists a directory,
  // '#file/<path>' opens a file page; a share URL boots the share root.
  routeFromHash();

  // Setup event listeners
  setupEventListeners();
  if (!SHARE) {
    // Upload/move drag&drop are write flows; share visitors are read-only.
    setupDragDrop();
    setupMoveDragDrop();
  }

  // Keep the sticky table header flush below the toolbar across viewport sizes.
  const toolbarEl = document.getElementById('toolbar');
  if (toolbarEl) {
    const syncToolbarHeight = () => {
      document.documentElement.style.setProperty('--toolbar-h', toolbarEl.offsetHeight + 'px');
    };
    syncToolbarHeight();
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(syncToolbarHeight).observe(toolbarEl);
    } else {
      window.addEventListener('resize', syncToolbarHeight);
    }
  }

  // Close context menu on click outside, scroll, or resize
  document.addEventListener('click', () => hideContextMenu());
  window.addEventListener('scroll', () => hideContextMenu(), { capture: true, passive: true });
  window.addEventListener('resize', () => hideContextMenu());

  // Collapse / expand transfers panel
  document.getElementById('transfers-toggle')?.addEventListener('click', () => {
    const panel = document.getElementById('transfers-panel');
    const btn = document.getElementById('transfers-toggle');
    if (!panel || !btn) return;
    const collapsed = panel.classList.toggle('collapsed');
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });

  // Clear finished transfer tasks (keep active and cancelling tasks)
  document.getElementById('transfers-clear')?.addEventListener('click', () => {
    transfers = transfers.filter(t => {
      if (t.status === 'active' || t.status === 'cancelling') return true;
      clearTimeout(t._cancelTimer);
      clearTimeout(t._autoRemoveTimer);
      return false;
    });
    renderTransfers();
  });
});

function setupEventListeners() {
  // Brand home link
  document.getElementById('brand-home')?.addEventListener('click', (e) => {
    e.preventDefault();
    navigate('');
  });

  // Upload button
  document.getElementById('btn-upload')?.addEventListener('click', () => {
    document.getElementById('file-input').click();
  });

  // Upload Folder button
  document.getElementById('btn-upload-folder')?.addEventListener('click', () => {
    document.getElementById('folder-input').click();
  });

  // File input change
  document.getElementById('file-input')?.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
      handleUpload(Array.from(e.target.files).map(f => ({ file: f, relPath: f.name })));
      e.target.value = '';
    }
  });

  // Folder input change
  document.getElementById('folder-input')?.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
      handleUpload(Array.from(e.target.files).map(f => ({ file: f, relPath: f.webkitRelativePath || f.name })));
      e.target.value = '';
    }
  });

  // New folder button
  document.getElementById('btn-mkdir')?.addEventListener('click', () => {
    if (!currentUser) { showToast('请先登录', 'error'); return; }
    showMkdirModal();
  });

  // New text file button
  document.getElementById('btn-new-file')?.addEventListener('click', () => {
    if (!currentUser) { showToast('请先登录', 'error'); return; }
    showNewFileModal();
  });

  // Toolbar inline filter & recursive search
  const fileFilterEl = document.getElementById('file-filter');
  fileFilterEl?.addEventListener('input', (e) => {
    applyFileFilter(e.target.value);
  });
  fileFilterEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runDeepSearch(e.target.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      exitSearchMode();
      e.target.blur();
    }
  });
  document.getElementById('file-filter-clear')?.addEventListener('click', () => {
    exitSearchMode();
    fileFilterEl?.focus();
  });
  document.getElementById('file-search-deep')?.addEventListener('click', () => {
    runDeepSearch(fileFilterEl ? fileFilterEl.value : '');
  });

  // Shortcuts help button
  document.getElementById('btn-shortcuts')?.addEventListener('click', () => {
    showShortcutsModal();
  });

  // Refresh button
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    if (currentView === 'file' && currentFilePath) {
      openFileDetail({ path: currentFilePath }, true);
    } else {
      loadFiles(currentPath, { restoreScroll: true });
    }
  });

  // Multi-select action bar
  document.getElementById('sel-download')?.addEventListener('click', () => downloadSelected());
  document.getElementById('sel-move')?.addEventListener('click', () => {
    const items = [...selectedPaths.values()];
    if (items.length) showMoveModal(items);
  });
  document.getElementById('sel-delete')?.addEventListener('click', () => deleteSelected());
  document.getElementById('sel-clear')?.addEventListener('click', () => clearSelection());
  document.getElementById('sel-share')?.addEventListener('click', () => {
    const items = [...selectedPaths.values()];
    if (items.length) showShareModal(items);
  });

  // Share management（我的分享 / admin: 全部）
  document.getElementById('btn-my-shares')?.addEventListener('click', () => showSharesModal());

  // Admin button
  document.getElementById('btn-admin')?.addEventListener('click', () => {
    toggleAdminPanel();
  });

  // Admin close button & backdrop click
  document.getElementById('admin-close')?.addEventListener('click', () => {
    closeAdminPanel();
  });
  document.getElementById('admin-backdrop')?.addEventListener('click', () => {
    closeAdminPanel();
  });

  // Admin tabs
  document.querySelectorAll('.admin-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      loadAdminPanel(tab.dataset.tab);
    });
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
    if (isModalOpen() || isAdminOpen()) return;

    const refreshCurrent = () => {
      if (currentView === 'file' && currentFilePath) {
        openFileDetail({ path: currentFilePath }, true);
      } else {
        loadFiles(currentPath, { restoreScroll: true });
      }
    };

    if (e.key === 'F5') {
      e.preventDefault();
      refreshCurrent();
      return;
    }

    if (e.key === '?') {
      e.preventDefault();
      showShortcutsModal();
      return;
    }

    if (e.key === '/' && currentView === 'list') {
      e.preventDefault();
      const filterInput = document.getElementById('file-filter');
      if (filterInput) {
        filterInput.focus();
        filterInput.select();
      }
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && currentView === 'list') {
      e.preventDefault();
      toggleSelectAll();
      return;
    }

    if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateUp();
      return;
    }

    if (e.key === 'Backspace') {
      e.preventDefault();
      navigateUp();
      return;
    }

    if (currentView === 'file') {
      const activeTag = document.activeElement && document.activeElement.tagName;
      if (activeTag !== 'VIDEO' && activeTag !== 'AUDIO') {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          navigateSiblingFile(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          navigateSiblingFile(1);
          return;
        }
      }
      return;
    }

    const onInteractive = !!(e.target && e.target.closest && e.target.closest('button, a, [role="button"]'));

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        moveRowFocus(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        moveRowFocus(-1);
        break;
      case 'Enter':
        if (!onInteractive && getFocusedRowEntry()) {
          e.preventDefault();
          openFocusedRow();
        }
        break;
      case ' ':
        if (!onInteractive && getFocusedRowEntry()) {
          e.preventDefault();
          toggleFocusedRowSelection();
        }
        break;
      case 'Delete':
        if (SHARE || !currentWritable) break;
        if (selectedPaths.size > 0) { deleteSelected(); break; }
        {
          const target = getFocusedRowEntry() || selectedFile;
          if (target) handleContextAction('delete', target);
        }
        break;
      case 'F2':
        if (SHARE || !currentWritable) break;
        {
          const single = selectedPaths.size === 1 ? [...selectedPaths.values()][0] : null;
          const target = single || getFocusedRowEntry() || selectedFile;
          if (target) handleContextAction('rename', target);
        }
        break;
    }
  });

  // Modal overlay safe click to close (both mousedown and click must target the backdrop)
  const modalOverlayEl = document.getElementById('modal-overlay');
  let modalMouseDownTarget = null;
  modalOverlayEl?.addEventListener('mousedown', (e) => {
    modalMouseDownTarget = e.target;
  });
  modalOverlayEl?.addEventListener('click', (e) => {
    if (e.target === modalOverlayEl && modalMouseDownTarget === modalOverlayEl) {
      hideModal();
    }
    modalMouseDownTarget = null;
  });

  // ESC to close topmost overlay (modal -> context menu -> admin panel -> selection -> filter/search -> file view)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (isModalOpen()) {
      hideModal();
      return;
    }
    const ctxMenu = document.getElementById('ctx-menu');
    if (ctxMenu && ctxMenu.style.display !== 'none') {
      hideContextMenu();
      return;
    }
    if (isAdminOpen()) {
      closeAdminPanel();
      return;
    }
    if (selectedPaths.size > 0) {
      clearSelection();
      return;
    }
    if (searchMode || (typeof activeFilter === 'string' && activeFilter.length > 0)) {
      exitSearchMode();
      return;
    }
    if (currentView === 'file') {
      const editCancel = document.getElementById('edit-cancel');
      if (editCancel) {
        editCancel.click();
        return;
      }
      navigate(currentPath, { restoreScroll: true });
    }
  });
}

let adminHideTimer = null;

function isAdminOpen() {
  const panel = document.getElementById('admin-panel');
  return !!(panel && panel.classList.contains('is-open') && !panel.classList.contains('is-closing'));
}

function openAdminPanel(targetTab = null, opts = {}) {
  const panel = document.getElementById('admin-panel');
  const backdrop = document.getElementById('admin-backdrop');
  if (!panel) return;
  if (adminHideTimer) {
    clearTimeout(adminHideTimer);
    adminHideTimer = null;
  }
  panel.classList.remove('is-closing');
  panel.style.display = 'flex';
  panel.classList.add('is-open');
  if (backdrop) {
    backdrop.classList.remove('is-closing');
    backdrop.style.display = 'block';
    backdrop.classList.add('is-open');
  }
  let tabEl = null;
  if (targetTab) {
    tabEl = document.querySelector(`.admin-tab[data-tab="${targetTab}"]`);
  }
  if (!tabEl) {
    tabEl = document.querySelector('.admin-tab.active') || document.querySelector('.admin-tab');
  }
  if (tabEl) {
    document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
    tabEl.classList.add('active');
    loadAdminPanel(tabEl.dataset.tab, opts);
  }
}

function closeAdminPanel(immediate = false) {
  const panel = document.getElementById('admin-panel');
  const backdrop = document.getElementById('admin-backdrop');
  if (!panel) return;
  if (adminHideTimer) {
    clearTimeout(adminHideTimer);
    adminHideTimer = null;
  }
  const finishClose = () => {
    panel.style.display = 'none';
    panel.classList.remove('is-open', 'is-closing');
    if (backdrop) {
      backdrop.style.display = 'none';
      backdrop.classList.remove('is-open', 'is-closing');
    }
  };
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (immediate || reduced || panel.style.display === 'none') {
    finishClose();
    return;
  }
  panel.classList.remove('is-open');
  panel.classList.add('is-closing');
  if (backdrop) {
    backdrop.classList.remove('is-open');
    backdrop.classList.add('is-closing');
  }
  adminHideTimer = setTimeout(() => {
    adminHideTimer = null;
    finishClose();
  }, 120);
}

function toggleAdminPanel() {
  if (isAdminOpen()) {
    closeAdminPanel();
  } else {
    openAdminPanel();
  }
}
