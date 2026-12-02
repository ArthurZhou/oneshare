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

  // Close context menu on click outside
  document.addEventListener('click', () => hideContextMenu());

  // Clear finished transfer tasks (keep active and cancelling tasks)
  document.getElementById('transfers-clear')?.addEventListener('click', () => {
    transfers = transfers.filter(t => {
      if (t.status === 'active' || t.status === 'cancelling') return true;
      clearTimeout(t._cancelTimer);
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

  // Refresh button
  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    loadFiles(currentPath);
  });

  // Multi-select action bar
  document.getElementById('sel-download')?.addEventListener('click', () => downloadSelected());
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

  // Admin close button
  document.getElementById('admin-close')?.addEventListener('click', () => {
    document.getElementById('admin-panel').style.display = 'none';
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
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
    const modalOpen = document.getElementById('modal-overlay')?.style.display === 'flex';
    const adminOpen = document.getElementById('admin-panel')?.style.display === 'flex';
    if (modalOpen || adminOpen) return;
    switch (e.key) {
      case 'Delete':
        if (SHARE) break;
        // Batch delete wins when multiple entries are selected.
        if (selectedPaths.size > 0) { deleteSelected(); break; }
        if (selectedFile) handleContextAction('delete', selectedFile);
        break;
      case 'F2':
        if (selectedFile && !SHARE) handleContextAction('rename', selectedFile);
        break;
      case 'F5':
        e.preventDefault();
        loadFiles(currentPath);
        break;
    }
  });

  // Modal overlay click to close
  document.getElementById('modal-overlay')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('modal-overlay')) {
      hideModal();
    }
  });

  // ESC to close topmost overlay (modal -> context menu -> admin panel)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const modalOverlay = document.getElementById('modal-overlay');
    if (modalOverlay && modalOverlay.style.display !== 'none') {
      hideModal();
      return;
    }
    const ctxMenu = document.getElementById('ctx-menu');
    if (ctxMenu && ctxMenu.style.display !== 'none') {
      hideContextMenu();
      return;
    }
    const adminPanel = document.getElementById('admin-panel');
    if (adminPanel && adminPanel.style.display !== 'none') {
      adminPanel.style.display = 'none';
    }
  });
}

function toggleAdminPanel() {
  const panel = document.getElementById('admin-panel');
  if (panel.style.display === 'none' || !panel.style.display) {
    panel.style.display = 'flex';
    // Activate first tab
    const firstTab = document.querySelector('.admin-tab');
    if (firstTab) firstTab.click();
  } else {
    panel.style.display = 'none';
  }
}
