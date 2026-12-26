/** Copy for the raid detail page (docs/04 § Raid detail). */

import { RAID_LEVEL } from '@/lib/character-level';
import { GUILD_TIMEZONE } from '@/lib/config';

export const RAID_EYEBROW = 'Raid';
export const BACK_TO_CALENDAR = 'Back to the calendar';

export const SUMMARY = {
  heading: 'Sign-ups',
  accepted: 'accepted',
  of: 'of',
  tentative: (n: number) => `${n} tentative`,
  coreNotAnswered: (n: number) => `${n} core not answered`,
  classes: 'Classes on the roster',
  onStandby: (n: number) => `${n} on stand-by`,
  lockIn: 'Roster lock-in',
  lockInPending: 'Core members answer by then to keep their slot.',
  lockedIn: 'Core slots nobody answered for have opened up.',
  notes: 'Notes',
  noNotes: 'No notes for this raid yet.',
  cancelled: 'This raid was cancelled.',
  cancelReason: 'Reason:',
  locksAt: 'Sign-ups close',
  locked: 'Sign-ups are closed',
  done: 'Finished',
};

export const SECTIONS = {
  accept: 'Accepted',
  tentative: 'Tentative',
  absent: 'Absent',
} as const;

export const SECTION_EMPTY = {
  accept: 'Nobody has accepted yet.',
  tentative: 'Nobody is tentative.',
  absent: 'Nobody has declined.',
} as const;

export const SET_BY = 'set by';
export const UNKNOWN_MAIN = 'No main on the roster';

export const OFFICER_ACTIONS = {
  heading: 'Officer actions',
  headingManaging: 'Officer actions · Managing sign-ups',
  manage: 'Manage sign-ups',
  manageHint: 'Shows answer controls, moves and a × to remove someone on each row and on stand-by.',
  manageHintEnded: 'Shows a × to remove someone on each row. Answers and moves closed when the raid ended.',
  edit: 'Edit raid',
  editTitle: 'Edit raid',
  save: 'Save changes',
  openThread: 'Open in Discord',
  notPosted: 'Not posted to Discord yet',
  notPostedHint: 'The bot posts each raid to #raid-signups on the series schedule.',
  cancel: 'Cancel raid',
  restore: 'Restore raid',
  cancelTitle: 'Cancel this raid?',
  cancelBody: 'Sign-ups stay on record and the raid stays on the calendar, marked cancelled. Everyone who accepted is told in Discord. You can restore it later.',
  cancelReason: 'Reason',
  cancelReasonHint: 'Shown on the Discord post and in the messages to those who accepted.',
  cancelReasonPlaceholder: 'Not enough healers this week',
  cancelConfirm: 'Cancel the raid',
  keep: 'Keep it',
  delete: 'Delete raid',
  deleteTitle: 'Delete this raid?',
  deleteBody:
    'The raid, every sign-up and any attendance recorded for it are removed for good. Nobody is told: the Discord post and its thread simply disappear. If people should hear about it, cancel the raid instead. This cannot be undone.',
  deleteSeries: 'It came from a weekly series: this week is skipped and the series carries on.',
  deleteConfirm: 'Delete the raid',
  finished: 'This raid has finished.',
  restoreFirst: 'Restore the raid to edit it.',
};

export const RAID_TOASTS = {
  edited: (name: string) => `Saved ${name}`,
  editedBothNights: (name: string) => `Saved ${name}, both nights`,
  editedThisNight: (name: string, weekday: string) => `Saved ${name}, ${weekday} only`,
  cancelled: (name: string) => `Cancelled ${name}`,
  restored: (name: string) => `Restored ${name}`,
};

export const EDIT_LINKED_NIGHTS = {
  legend: 'Make these changes to both nights, or just this one?',
  intro: (thisNight: string, otherNight: string) => `This raid runs on two nights: ${thisNight} and ${otherNight}.`,
  both: 'Both nights',
  bothHint: 'Date and start time still change on this night only.',
  thisNight: 'This night only',
  thisNightHint: (otherNight: string) => `${otherNight} keeps its current settings.`,
  otherEnded: (otherNight: string) => `${otherNight} has ended, so changes apply to this night only.`,
};

export function onBehalfToast(name: string, response: string | null): string {
  return response ? `${name} marked ${response}` : `${name}'s answer cleared`;
}

/** The roster grouped by role (SYNC-SPEC §9.5). */
export const ROSTER = {
  heading: 'Roster',
  empty: 'Nobody has signed up for this raid yet.',
  noRole: 'No main set',
  /** Screen readers hear why a row names a role in place of the spec. */
  chosenFor: (usually: string) => ` (chosen for this raid; usually ${usually})`,
  accepted: (accepted: number, total: number) => `${accepted} of ${total} accepted`,
  tentative: (n: number) => `${n} tentative`,
  coreNotAnswered: (n: number) => `${n} core not answered`,
  open: (n: number) => `· ${n} open`,
  emptyRole: { tank: 'No tanks have signed up yet.', healer: 'No healers have signed up yet.', dps: 'No DPS have signed up yet.' },
  absent: 'Absent',
  noAbsent: 'Nobody has declined.',
  member: 'Member',
  updated: 'Updated',
  answer: 'Answer',
  via: 'Via',
  noAnswer: 'No answer yet',
  notAnswered: 'Not answered',
  core: 'Core',
  you: '(you)',
  answerFor: 'Answer for them',
  answerForTitle: (name: string, answer: string) => `Mark ${name} ${answer}?`,
  setAnswerFor: 'Set their answer for',
  setByYou: 'Their answer is recorded as set by you.',
  cancel: 'Cancel',
  save: 'Save',
  attended: 'Attended',
  missed: 'Did not attend',
  reasonPrefix: 'Reason:',
};

export const ANSWER_LABEL = { accept: 'Accepted', tentative: 'Tentative', absent: 'Absent' } as const;

export const STANDBY = {
  heading: 'Stand-by',
  ledeMember: 'Signed up but not in a slot. Members who accepted move onto the roster automatically when a slot opens, and get a message. Tentative members stay on stand-by until they accept.',
  ledeOfficer: 'Signed up but not in a slot, in line order for each role. The first Accept moves in when a slot opens; officers move Tentatives and socials.',
  /** Stand-by off (SYNC-SPEC §7): nothing fills, so the ledes don't promise a move. */
  ledeOffMember: 'Signed up but not in a slot. This raid is core list only, so nobody moves onto the roster unless an officer gives them a slot.',
  ledeOffOfficer: 'Signed up but not in a slot, in line order for each role. This raid is core list only, so nobody moves in when a slot opens; officers give out open slots.',
  empty: 'Nobody on stand-by.',
  social: 'Social',
  place: (n: number) => `Place ${n}`,
  moveToRoster: 'Move to roster',
  moved: (name: string) => `${name} moved to the roster`,
};

/** An officer moving a slot holder to stand-by and choosing who gets the slot (design 613, officer-move-*). */
export const MOVE_OFF = {
  button: 'Move to stand-by',
  title: (name: string) => `Move ${name} to stand-by?`,
  who: (role: string) => `Who gets the ${role} slot`,
  open: 'Leave the spot open',
  next: 'Next in line',
  social: 'Social',
  place: (n: number) => `Place ${n}`,
  after: (name: string) => `${name} gets a Discord message and stays on stand-by until an officer moves them back.`,
  afterUnanswered: (name: string) => `${name} hasn't answered, so they get no message and stay unanswered. An officer can still answer for them.`,
  coreEnds: (name: string) => `${name}'s core slot ends.`,
  nobody: (plural: string, role: string) => `Nobody is on stand-by for ${plural}, so the ${role} slot opens. The next ${role} who accepts takes it.`,
  cancel: 'Cancel',
  moved: (name: string, taker: string | null, role: string) => (taker ? `${name} moved to stand-by; ${taker} took the ${role} slot` : `${name} moved to stand-by; the ${role} slot is open`),
  coreEnded: (name: string, taker: string | null, role: string) => (taker ? `${name}'s core slot ended; ${taker} took the ${role} slot` : `${name}'s core slot ended; the ${role} slot is open`),
};

/** "Over by N" for officers (SYNC-SPEC §3, §9.5): a role holding more members than slots. */
export const OVER = {
  pill: (n: number) => `Over by ${n}`,
  note: (held: number, slots: number, label: string, plural: string, over: number) =>
    `${held} ${plural} hold ${slots} slots, so ${plural} are over by ${over}. Move someone to stand-by, or add ${over === 1 ? `a ${label} slot` : `${over} ${label} slots`} in Edit raid.`,
};

/** The member's own place (SYNC-SPEC §8), as the pill beside their answer. */
export const PLACE_PILL = {
  coreHeld: 'Core slot held',
  coreTentative: 'Core · Tentative',
  core: 'Core slot',
  roster: 'On the roster',
  standby: 'Stand-by',
  noSlots: 'No slots left',
  coreOnly: 'Core list only',
};
export const NO_SLOTS_LINE = "Accept to join stand-by; we'll message you if a slot opens.";

export const UNANSWERED = {
  nudge: 'Nudge core members',
  nudgeHint: (n: number) => `Sends a Discord DM to each of the ${n} core member${n === 1 ? '' : 's'} who haven't answered.`,
  nudged: (n: number) => (n === 1 ? 'Nudged 1 member in Discord' : `Nudged ${n} members in Discord`),
  noThread: 'The raid is not posted to Discord yet.',
};

/** "Add someone" on the roster heading: an officer answers for a member who isn't on the raid. */
export const ADD_SOMEONE = {
  button: 'Add someone',
  title: 'Add someone to this raid',
  lede: 'Pick a raider, trial or officer who has not answered, and set their answer. They show up on the raid as soon as you add them.',
  member: 'Member',
  choose: 'Choose a member…',
  answer: 'Their answer',
  nights: 'Add them to',
  add: 'Add',
  cancel: 'Cancel',
  close: 'Close',
  empty: 'Every raider, trial and officer is already on this raid.',
};

/** "Remove" on every row, Add someone's pair: an officer takes a member off the raid, quietly. */
export const REMOVE = {
  label: (name: string) => `Remove ${name} from this raid`,
  title: (name: string) => `Remove ${name} from this raid?`,
  fromRoster: (name: string, role: string | null) => (role ? `${name} comes off the roster and gives up their ${role} slot.` : `${name} comes off the roster.`),
  fromHeld: (name: string, role: string | null) => (role ? `${name} hasn't answered yet. They come off the roster and give up the ${role} slot held for them.` : `${name} hasn't answered yet. They come off the roster.`),
  fromStandby: (name: string) => `${name} comes off stand-by.`,
  fromAbsent: (name: string) => `${name} comes off the Absent list.`,
  movesUp: (role: string) => `If that frees a ${role} slot, it stays open. Nobody moves in from stand-by.`,
  core: (character: string) => `Their core slot with ${character} ends for this raid only. They stay core for later raids.`,
  reserves: (n: number) => (n === 1 ? 'Their loot reserve for this raid is deleted.' : `Their ${n} loot reserves for this raid are deleted.`),
  /** A shared pair: removing one night leaves the other sign-up, so the reserves stay. */
  reservesStay: (n: number) => (n === 1 ? 'Their loot reserve stays: they are still signed up for the other night.' : `Their ${n} loot reserves stay: they are still signed up for the other night.`),
  /** A shared pair with no other sign-up left to keep them: they cover both nights and are deleted. */
  reservesShared: (n: number) => (n === 1 ? 'Their loot reserve covers both nights and is deleted.' : `Their ${n} loot reserves cover both nights and are deleted.`),
  quiet: "They aren't told. They can answer again, or you can add them back with Add someone.",
  quietStarted: "They aren't told.",
  nights: 'Remove them from',
  oneNightOnly: (otherStartsAt: string) => `They haven't signed up for ${new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: GUILD_TIMEZONE }).format(new Date(otherStartsAt))}, so only this night changes.`,
  keep: 'Keep them',
  confirm: 'Remove',
  removed: (name: string) => `${name} removed from this raid`,
  removedBoth: (name: string) => `${name} removed from both nights`,
  removedFrom: (name: string, day: string) => `${name} removed from ${day}`,
  alreadyRemoved: (name: string) => `${name} was already removed`,
  alreadyRemovedFrom: (name: string, day: string) => `${name} was already removed from ${day}`,
  couldNotRemove: (name: string) => `Couldn't remove ${name}`,
};

export const ATTENDANCE = {
  heading: 'Mark attendance',
  lede: 'Tick everyone who showed up. Accepted members are ticked to start with; tentative ones are not.',
  empty: 'Nobody accepted or was tentative, so there is nobody to mark.',
  standby: 'stand-by',
  save: 'Save attendance',
  saved: (n: number) => (n === 1 ? 'Attendance saved for 1 member' : `Attendance saved for ${n} members`),
};

export const RESPONSE_NOTES = {
  bringing: 'Bringing',
  role: 'Role',
  /** "Bringing Quill Case as Healer" once sign-ups close; the role only when it isn't the character's own. */
  bringingAs: 'as',
  characterChanged: 'Character changed',
  locked: 'Sign-ups are closed. Ask an officer if something changed.',
  youAnswered: 'You answered',
};

/**
 * The window before a change that gives up a slot. The server sends the warning text (SYNC-SPEC §8)
 * in Discord's words; the site says Absent where Discord says Declining.
 */
export const GIVE_UP = {
  title: 'Give up your slot?',
  coreTitle: 'Give up your core slot?',
  keep: 'Keep my slot',
  confirm: 'Confirm',
  /** The overlap variant: an answer for a raid that overlaps one the member is core in. */
  overlapTitle: 'Answer for an overlapping raid?',
  overlapBack: 'Go back',
  overlapConfirm: 'Answer anyway',
  /** The window's title: a core slot is named as one. */
  titleFor: (warning: string) => (/ core slot\b/.test(warning) ? GIVE_UP.coreTitle : GIVE_UP.title),
  /** The warning as the site words it. */
  text: (warning: string) => warning.replace(/^Declining gives up/, 'Answering Absent gives up'),
};

/** The character question a member with alts answers before a first Accept or Tentative. */
export const CHARACTER_QUESTION = {
  title: 'Which character are you bringing?',
  legend: 'Character',
  main: 'Main',
  makeDefault: 'Use this character by default',
  hint: 'You can change this in Manage characters on the Roster page.',
  cancel: 'Cancel',
  accept: 'Accept',
  tentative: 'Tentative',
};

/** The question before signing up with, or bringing, a character known to be under level 60 (#567). */
export const UNDER_60 = {
  warning: (name: string, level: number) => `${name} is level ${level}, not yet ${RAID_LEVEL}.`,
  signUpTitle: (name: string) => `Sign up with ${name}?`,
  signUpBody: (name: string, level: number) => `${name} is level ${level}, not yet ${RAID_LEVEL}. Sign up anyway?`,
  signUpAnyway: 'Sign up anyway',
  cancel: 'Cancel',
  bringTitle: (name: string) => `Bring ${name}?`,
  bringBody: (name: string, level: number) => `${name} is level ${level}, not yet ${RAID_LEVEL}. Bring ${name} anyway?`,
  keep: (name: string) => `Keep ${name}`,
  bring: (name: string) => `Bring ${name}`,
};

/** An officer changing the character and role someone brings (design 714, officer-choosing). */
export const CHANGE = {
  button: 'Change',
  buttonLabel: (name: string) => `Change what ${name} brings`,
  title: (name: string) => `What is ${name} bringing?`,
  character: 'Character',
  role: 'Role',
  /** Who is told; left out on the officer's own row, which follows the member rules. */
  dm: (name: string) => `${name} gets a Discord message saying what they're bringing.`,
  over: (plural: string, name: string, over: number) => `${plural} are full. ${name} keeps a slot, so ${plural} will be over by ${over}.`,
  standby: (name: string, role: string) => `${name} moves to the end of the ${role} stand-by line.`,
  plays: (name: string, role: string) => `${name} plays ${role}.`,
  under: (name: string, level: number) => `${name} is level ${level}, not yet ${RAID_LEVEL}.`,
  cancel: 'Cancel',
  save: 'Save',
  bring: (character: string) => `Bring ${character}`,
  toast: (name: string, character: string, role: string) => `${name} now brings ${character} as ${role}`,
  toastDetail: "They'll get a Discord message.",
};
