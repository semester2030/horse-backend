'use strict';

/**
 * Accept horseIds or horse_ids only when the value is an array of non-empty strings.
 * An object, number, or mixed list is rejected before any store write.
 */
function readHorseIdList(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, message: 'جسم الطلب يجب أن يكون كائنًا' };
  }
  const hasCamel = Object.prototype.hasOwnProperty.call(body, 'horseIds');
  const hasSnake = Object.prototype.hasOwnProperty.call(body, 'horse_ids');
  if (!hasCamel && !hasSnake) {
    return { ok: false, status: 400, message: 'الحقل horseIds أو horse_ids مطلوب' };
  }
  if (hasCamel && hasSnake) {
    const a = JSON.stringify(body.horseIds);
    const b = JSON.stringify(body.horse_ids);
    if (a !== b) {
      return { ok: false, status: 400, message: 'horseIds و horse_ids مختلفان' };
    }
  }
  const raw = hasCamel ? body.horseIds : body.horse_ids;
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, message: 'horseIds يجب أن تكون قائمة' };
  }
  const horseIds = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      return { ok: false, status: 400, message: 'عناصر horseIds يجب أن تكون نصوصًا غير فارغة' };
    }
    horseIds.push(item.trim());
  }
  return { ok: true, horseIds };
}

function readHorseIdItem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, message: 'جسم الطلب يجب أن يكون كائنًا' };
  }
  const horseId = body.horseId != null ? body.horseId : body.horse_id;
  if (typeof horseId !== 'string' || horseId.trim() === '') {
    return { ok: false, status: 400, message: 'horseId يجب أن يكون نصًا' };
  }
  return { ok: true, horseId: horseId.trim() };
}

module.exports = { readHorseIdList, readHorseIdItem };
