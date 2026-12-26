/** Copy for the reserves section of the raid detail page. */
import { REASONS } from '@/lib/loot-rules';

/** The reserve lock's gap before the first night, in words; nothing when reserves stay open until the start. */
const gapBefore = (minutes: number) => (minutes <= 0 ? 'when the first night started' : `${minutes === 120 ? 'two hours' : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`} before the first night`);

const pickUpTo = (count: number) => `Pick up to ${count === 1 ? '1 item' : `${count} different items`}.`;

export const RESERVES = {
  heading: 'Loot reserves',
  reserve: 'Reserve loot',
  /**
   * The section's first line, followed by the lock time and `ledeTail`. `nights` names both nights of a shared pair
   * ("Tuesday, Dec 15 and Thursday, Dec 17"); `older` is a pair scheduled before reserves were shared.
   */
  lede: (count: number, nights: string | null, older = false) => `${pickUpTo(count)} All your picks are equal. ${nights ? `Your picks cover both nights, ${nights}. Reserves lock at` : older ? 'Reserves for this night lock at' : 'Reserves for this raid will lock at'}`,
  /** After the lock time: the follow-up night's page also says why the lock is early. */
  ledeTail: (sharedFollowUp: boolean, lockGap: number) => (sharedFollowUp ? `, ${gapBefore(lockGap).replace('started', 'starts')}.` : '.'),
  locked: 'Reserves are locked. Please contact an officer to request a change.',
  /** Locked on a shared pair: the lock counted from the first night. */
  lockedPair: (lockGap: number) => `Reserves are locked. They locked ${gapBefore(lockGap)}. Please contact an officer to request a change.`,
  /** Locked, a shared pair, and the member holds none: they joined after the first night's lock. */
  lockedLate: (lockGap: number) => `Reserves are locked. They locked ${gapBefore(lockGap)}. Please contact an officer to add yours.`,
  thisNight: 'this night',
  firstCancelledTitle: 'The first night was cancelled.',
  /** `night` is the night the lock now counts from, named on either night's page. */
  firstCancelled: (night: string) => `Your picks now count for ${night} only, and reserves lock at`,
  olderPair: (other: string) => `This pair was scheduled before reserves were shared. Your reserves for this night are separate from ${other}'s.`,
  sharedBadge: 'both nights',
  pickedOf: (picked: number, count: number) => `${picked} of ${count} picked`,
  /** Every slot is filled and an item not yet picked is open: choosing it swaps the selected reserve. */
  atLimit: (count: number, slot: number) => `This raid allows ${count} reserve${count === 1 ? '' : 's'}. Choosing this item replaces Reserve ${slot + 1}, or remove one first.`,
  allowed: (count: number) => `This raid allows ${count} reserve${count === 1 ? '' : 's'} per member.`,
  officerLede: 'Officers see every member’s picks for both nights.',
  byMember: 'By member',
  byItem: 'By item',
  groupList: 'Group the list',
  member: 'Member',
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
  slot: (index: number) => `Reserve ${index + 1}`,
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
  choose: (slot: number) => `Choose as reserve ${slot + 1}`,
  picked: (slot: number) => `Picked as reserve ${slot + 1}`,
  pickedDetails: (slot: number, name: string | null) => `Picked as ${name === null ? 'your' : `${name}'s`} reserve ${slot + 1}`,
  /** `name` is null when choosing for yourself. */
  otherSlot: (name: string | null) => `${name === null ? 'Your' : `${name}'s`} other reserve`,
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
  /** Followed by the lock time and `ledeTail`. */
  windowLede: (count: number, nights: string | null) => `Please select up to ${count === 1 ? '1 item' : `${count} different items`}. ${count === 1 ? '' : 'They are all equal. '}${nights ? `Your picks count on both nights, ${nights}. ` : ''}You can change your selection until`,
  followUpNote: (firstNight: string) => `You are on the follow-up night. These are the same reserves you see on ${firstNight}.`,
  notNow: 'Not now',
  cancel: 'Cancel',
  undo: 'Undo',
  saved: 'Reserves saved',
  savedFor: (name: string) => `Saved ${name}'s reserves`,
  cleared: 'Reserves cleared',
  switchFailed: (reason: string) => `Reserves cleared. Character not changed. ${reason}`,
  /** The member removed some picks and switched character: the removal is saved, the other picks were left alone. */
  removalSwitchFailed: (reason: string) => `Your removal is saved. Character not changed. ${reason}`,
  removalSwitchUnconfirmed: "Your removal is saved. Couldn't confirm the character change. Reload the page to check before trying again.",
  switchUnconfirmed: "Reserves cleared. Couldn't confirm the character change. Reload the page to check before trying again.",
  removed: (_kind: string, item: string, reason: string) => `Removed reserve on ${item}: ${reason}`,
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
