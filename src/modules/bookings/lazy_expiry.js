'use strict';

function createLazyExpiry({ store, bookingOccupancy, verticalTxnRelease }) {
  function runLazyExpiry() {
    let dirty = false;
    if (
      bookingOccupancy.expireStalePendingBookings(
        store.bookings,
        undefined,
        (expired) => {
          verticalTxnRelease.releaseVerticalReservations(store, expired);
        },
      ) > 0
    ) {
      dirty = true;
    }
    if (
      store.expertRequests &&
      bookingOccupancy.expireStaleExpertRequests(store.expertRequests) > 0
    ) {
      dirty = true;
    }
    return dirty;
  }
  return { runLazyExpiry };
}

module.exports = { createLazyExpiry };
