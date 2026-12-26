/** Copy for the reserves section of the raid detail page. */
import { REASONS } from '@/lib/loot-rules';

export const RESERVES = {
  heading: 'Loot reserves',
  reserve: 'Reserve loot',
  /** Followed by the lock time and a full stop. */
  lede: 'You may select two loot reserves per raid, on different items. Both count the same. Reserves for this raid will lock at',
  locked: 'Reserves are locked. Please contact an officer to request a change.',
  lockedOfficer: 'Reserves are locked. As an officer, you can still change them.',
  cancelled: 'This raid was cancelled.',
  /** Officers switched reserves off for this raid. */
  off: 'Reserves are off for this raid.',
  notEligible: 'You must be signed up for this raid to reserve items.',
  /** A member on trial can't reserve; the same words the reserve route refuses with. */
  trial: REASONS.trial,
  noCharacter: 'Add a character on the roster to reserve.',
  forWhom: 'Reserves for',
  you: (name: string) => `${name} (you)`,
  character: 'Which character?',
  singleCharacter: 'Character',
  hr: 'Reserve 1',
  sr: 'Reserve 2',
  /** Previously won by this character, not an officer's block (that is `notOpen`). */
  blocked: 'Previously won',
  /** An officer closed this item to reserves; the same words the reserve route refuses with. */
  notOpen: REASONS.itemBlocked,
  /** Under a saved pick on an item blocked after it was saved; the route keeps it until removed. */
  keptBlocked: `${REASONS.itemBlocked}. You can keep it or remove it.`,
  search: 'Search items',
  items: 'Items',
  choosingSlot: "Which reserve you're choosing",
  choosing: 'Choosing',
  notPicked: 'Not picked',
  noMatches: 'No items match. Try another name.',
  itemCount: (shown: number, total: number) => `${shown} of ${total} items`,
  details: 'Item details',
  detailsEmpty: 'Select an item to see who reserved it.',
  trash: 'Trash',
  shared: 'Shared',
  dropsFrom: (names: string) => `Drops from ${names}`,
  choose: (kind: 'HR' | 'SR') => `Choose as reserve ${kind === 'HR' ? '1' : '2'}`,
  picked: (kind: 'HR' | 'SR') => `Picked as reserve ${kind === 'HR' ? '1' : '2'}`,
  pickedDetails: (kind: 'HR' | 'SR', name: string | null) => `Picked as ${name === null ? 'your' : `${name}'s`} reserve ${kind === 'HR' ? '1' : '2'}`,
  /** `name` is null when choosing for yourself. */
  otherSlot: (_kind: 'HR' | 'SR', name: string | null) => `${name === null ? 'Your' : `${name}'s`} other reserve`,
  ineligible: 'This item is ineligible to be reserved for this raid.',
  remove: 'Remove',
  yours: 'yours',
  editing: 'editing',
  save: 'Save reserves',
  yourReserves: 'Your reserves',
  none: "You haven't picked reserves for this raid.",
  noPick: 'None',
  pick: 'Pick reserves',
  /** A trial who still holds reserves from before. */
  removeMine: 'Remove my reserves',
  change: 'Change reserves',
  /** The reserves window. */
  title: 'Pick your reserves',
  titleFor: (name: string) => `Pick reserves for ${name}`,
  /** Followed by the lock time and a full stop. */
  windowLede: 'Please select two loot reserves on different items. Both count the same. You can change your selection until',
  notNow: 'Not now',
  cancel: 'Cancel',
  undo: 'Undo',
  saved: 'Reserves saved',
  savedFor: (name: string) => `Saved ${name}'s reserves`,
  cleared: 'Reserves cleared',
  switchFailed: (reason: string) => `Reserves cleared. Character not changed. ${reason}`,
  switchUnconfirmed: "Reserves cleared. Couldn't confirm the character change. Reload the page to check before trying again.",
  removed: (_kind: 'HR' | 'SR', item: string, reason: string) => `Removed reserve on ${item}: ${reason}`,
  sameItem: REASONS.sameItem,
  reservedForRaid: 'reserved for this raid',
  count: (n: number) => `${n} reserved`,
  reservedBy: 'Currently reserved by',
  noOne: 'No one has reserved this yet.',
  /** Screen-reader label for opening the list of holders. */
  showNames: (item: string) => ` for ${item}: show names`,
  listHeading: 'Who reserved what',
  showList: (count: number) => `Show who reserved what · ${count} ${count === 1 ? 'item' : 'items'}`,
  hideList: 'Hide who reserved what',
  listEmpty: 'No reserves yet.',
};
