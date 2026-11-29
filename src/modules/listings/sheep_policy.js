'use strict';

const SHEEP_FEATURES_ENABLED = false;
const SHEEP_PAUSED_MESSAGE =
  'خدمات الأغنام متوقفة مؤقتاً في المرحلة الأولى. نركز حالياً على الخيل والإبل والصقور.';

function isSheepSpecies(value) {
  return String(value || '')
    .trim()
    .toLowerCase() === 'sheep';
}

function rejectSheepPaused(res) {
  if (SHEEP_FEATURES_ENABLED) return false;
  res.status(403).json({ message: SHEEP_PAUSED_MESSAGE });
  return true;
}

function stripSheepListings(list) {
  if (SHEEP_FEATURES_ENABLED) return list;
  return list.filter((item) => !isSheepSpecies(item.species || item.type));
}

module.exports = {
  SHEEP_FEATURES_ENABLED,
  SHEEP_PAUSED_MESSAGE,
  isSheepSpecies,
  rejectSheepPaused,
  stripSheepListings,
};
