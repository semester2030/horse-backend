'use strict';

function cloneValue(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function cloneStore(store) {
  const snap = {};
  for (const key of Object.keys(store)) {
    const value = store[key];
    if (value instanceof Map) {
      const copy = new Map();
      for (const [id, row] of value.entries()) copy.set(id, cloneValue(row));
      snap[key] = copy;
    } else if (value && typeof value === 'object') {
      snap[key] = cloneValue(value);
    } else {
      snap[key] = value;
    }
  }
  return snap;
}

function restoreStore(store, snap) {
  if (!snap) return;
  for (const key of Object.keys(store)) {
    if (!Object.prototype.hasOwnProperty.call(snap, key)) delete store[key];
  }
  for (const key of Object.keys(snap)) store[key] = snap[key];
}

module.exports = { cloneStore, restoreStore };
