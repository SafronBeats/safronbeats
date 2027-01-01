'use strict';

const ONE_SHOT_GROUPS = Object.freeze([
  { key: 'kicks', label: 'Kicks', singular: 'Kick', count: 4 },
  { key: 'snares', label: 'Snares', singular: 'Snare', count: 4 },
  { key: 'closed-hats', label: 'Closed hats', singular: 'Closed hat', count: 4 },
  { key: 'open-hats', label: 'Open hats', singular: 'Open hat', count: 4 },
  { key: 'toms', label: 'Toms', singular: 'Tom', count: 4 },
  { key: 'fx', label: 'FX', singular: 'FX', count: 4 },
  { key: 'samples', label: 'Samples', singular: 'Sample', count: 5 },
].map(Object.freeze));

const ONE_SHOT_SLOTS = Object.freeze(ONE_SHOT_GROUPS.flatMap((group) =>
  Array.from({ length: group.count }, (_, index) => {
    const slot = index + 1;
    return Object.freeze({
      id: `${group.key}-${slot}`,
      group: group.key,
      slot,
      defaultName: `${group.singular} ${slot}`,
    });
  })
));

const SLOT_BY_ID = new Map(ONE_SHOT_SLOTS.map((slot) => [slot.id, slot]));

function getOneShotSlot(id) {
  return SLOT_BY_ID.get(String(id || '')) || null;
}

function oneShotFileField(id) {
  return `oneShot_${id}`;
}

function oneShotNameField(id) {
  return `oneShotName_${id}`;
}

function oneShotRemoveField(id) {
  return `oneShotRemove_${id}`;
}

module.exports = {
  ONE_SHOT_GROUPS,
  ONE_SHOT_SLOTS,
  getOneShotSlot,
  oneShotFileField,
  oneShotNameField,
  oneShotRemoveField,
};
