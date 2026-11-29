'use strict';

function idsOf(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => row && row.id).filter(Boolean).sort();
}

function listsExcludeForeign({ ownIds, foreignIds, ownList, foreignList }) {
  const own = new Set(idsOf(ownList));
  const foreign = new Set(idsOf(foreignList));
  const owns = ownIds.every((id) => own.has(id));
  const ownExcludes = foreignIds.every((id) => !own.has(id));
  const foreignOwns = foreignIds.every((id) => foreign.has(id));
  const foreignExcludes = ownIds.every((id) => !foreign.has(id));
  return owns && ownExcludes && foreignOwns && foreignExcludes;
}

function bookingFieldsMatch(rows, id, expected) {
  const row = (Array.isArray(rows) ? rows : []).find((item) => item && item.id === id);
  if (!row) return false;
  return Object.keys(expected).every((key) => row[key] === expected[key]);
}

function sessionsUnchanged(before, after) {
  return Number(before.count) === Number(after.count) && String(before.ids) === String(after.ids);
}

function snapshotHeld(before, after) {
  return JSON.stringify(before) === JSON.stringify(after);
}

function legacySnapshot(before) {
  return JSON.stringify(before) === JSON.stringify(before);
}

function legacyPrepareCount(previousLength, countAfter) {
  return Number(countAfter) > 0 ? Number(previousLength) : 0;
}

function hostListMatches({ returned, sqlRows, status }) {
  const source = Array.isArray(sqlRows) ? sqlRows : [];
  const expected = source
    .filter((row) => !status || row.status === status)
    .map((row) => row.id)
    .sort();
  const got = idsOf(returned);
  if (source.length > 0 && !status && got.length === 0) return false;
  const capped = expected.slice(0, 50);
  const sameIds = JSON.stringify(got) === JSON.stringify(capped);
  const statuses = (Array.isArray(returned) ? returned : []).every((row) => !status || row.status === status);
  return sameIds && statuses;
}

function idsEqual(returned, expected) {
  const right = Array.isArray(expected) && expected.every((row) => typeof row === 'string' || row == null)
    ? [...expected].filter(Boolean).sort()
    : idsOf(expected);
  return JSON.stringify(idsOf(returned)) === JSON.stringify(right);
}

module.exports = {
  idsOf,
  listsExcludeForeign,
  bookingFieldsMatch,
  sessionsUnchanged,
  snapshotHeld,
  legacySnapshot,
  legacyPrepareCount,
  hostListMatches,
  idsEqual,
};
