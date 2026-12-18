const SLOT_COUNT = 30;

function createNameTicker(users) {
  const participants = Array.isArray(users) ? users.slice() : [];
  let cursor = 0;
  return {
    next() {
      if (participants.length === 0) return null;
      const user = participants[cursor];
      cursor = (cursor + 1) % participants.length;
      return user;
    }
  };
}

function nextSlotIndex(filledSlots) {
  const len = Array.isArray(filledSlots) ? filledSlots.length : 0;
  return len >= SLOT_COUNT ? 0 : len;
}

module.exports = { SLOT_COUNT, createNameTicker, nextSlotIndex };
