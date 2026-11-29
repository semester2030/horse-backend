'use strict';

function createViewerFilters({ isUserBlocked, isTargetHiddenForUser, videoOwnership }) {
  function filterListingsForViewer(list, viewer) {
    let out = list.filter((h) => !h.hidden && h.status !== 'removed');
    if (!viewer) return out;
    return out.filter((h) => {
      const ownerId = h.userId || h.ownerId || h.sellerId;
      if (isUserBlocked(viewer, ownerId)) return false;
      if (isTargetHiddenForUser(viewer, 'listing', h.id)) return false;
      return true;
    });
  }

  function filterVideosForViewer(list, viewer) {
    const viewerUserId = viewer ? String(viewer.id || '') : '';
    let out = list.filter((v) =>
      videoOwnership.includeVideoForViewer(v, viewerUserId || null),
    );
    if (!viewer) return out;
    return out.filter((v) => {
      const ownerId = v.userId || v.ownerId;
      if (isUserBlocked(viewer, ownerId)) return false;
      if (isTargetHiddenForUser(viewer, 'video', v.id)) return false;
      return true;
    });
  }

  return { filterListingsForViewer, filterVideosForViewer };
}

module.exports = { createViewerFilters };
