/** Copy for the raid calendar (docs/04 § Raid calendar, docs/03 § Empty states, § Session states). */

export const CALENDAR_HEAD = {
  eyebrow: 'Members',
  title: 'Raid calendar',
  lede: "Bureaucracy's upcoming raids and attendance. Attendance answers in Discord are reflected on the web calendar as well.",
};

export const CALENDAR_EMPTY = {
  title: 'Nothing on the calendar yet',
  body: 'Officers schedule raids from Discord or here. The next one will show up the moment it is posted.',
};

export const CALENDAR_PAST_EMPTY = 'No raids have happened yet.';

/** docs/03 § Session states, 4: a one-line prompt above the list, never a block. */
export const AVAILABILITY_PROMPT = 'You have not painted your availability yet. Officers use it to pick raid nights.';

export const SCHEDULE_RAID = 'Schedule a raid';

/** The schedule form (docs/04 § Raid calendar head). */
export const SCHEDULE_FORM = {
  title: 'Schedule a raid',
  template: 'Raid',
  templatePlaceholder: 'Pick a raid template',
  templateLocked: "A raid's template can't be changed. To fix it, delete the raid and schedule it again.",
  templateNeeded: 'Set up a raid template before you schedule a raid.',
  templateNeededLink: 'Open raid management',
  titleAddition: 'Title addition',
  titleAdditionHint: 'Optional. Added after the raid name, such as Key Run.',
  titleAdditionShown: (title: string) => `The title reads “${title}”.`,
  date: 'Date',
  time: 'Start',
  guildHint: 'Guild time. Members see it in their own zone too.',
  addFollowUp: 'Add a follow-up night',
  followUpHint: 'For a raid that carries on another night in the same raid week.',
  followUpTitle: 'Follow-up night',
  followUpNote: 'Same raid, length, roles, core members and settings as the first night. Members answer each night. Reserves are shared by both nights.',
  removeFollowUp: 'Remove',
  duration: 'Length',
  requirements: 'Needed',
  notes: 'Notes',
  notesHint: 'Optional. Shown on the raid page.',
  submit: 'Schedule',
  cancel: 'Cancel',
  preview: 'Members will see',
  reservesAllowed: 'Reserves allowed',
  standbyAllowed: 'Allow stand-by',
  standbyOff: 'Core list only: only core members and people already signed up can Accept or be Tentative. Nobody moves in from stand-by; officers fill open slots.',
  closeSignups: 'Close sign-ups before the start',
  closeSignupsOn: (guild: string, mine: string | null, before: string) => `Sign-ups close at ${guild} guild time${mine ? ` (${mine} yours)` : ''}, ${before} before the start.`,
  closeSignupsOff: 'Sign-ups stay open until the start.',
  lockIn: 'Roster lock-in (hours before)',
  lockInHint: (when: string, before: string) => `Lock-in at ${when}, ${before} before the start. Can't be later than sign-ups close.`,
  lockInHintBare: "Can't be later than sign-ups close.",
  scopeLegend: 'Apply the core list change to',
  scopeIntro: (series: string) => `You changed the core list. This raid is part of the ${series} series.`,
  scopeThis: 'This raid only',
  scopeFuture: 'This and future raids',
  scopeFutureHint: "Also changes the series' list, so raids it makes later use it.",
};

/** The core members picker in the schedule and edit forms (design 613). */
export const CORE_PICKER = {
  legend: 'Core members',
  hint: 'Optional. Each core character holds a slot in its role until roster lock-in. One character per member.',
  picked: (n: number) => `${n} picked`,
  rolePicked: (n: number, slots: number) => `${n} of ${slots} picked`,
  over: (n: number) => `Over by ${n}`,
  nonePicked: 'None picked.',
  loading: 'Loading the roster…',
  loadFailed: "Couldn't load the roster — close this and try again.",
  windowTitle: (plural: string) => `Core ${plural}`,
  windowHint: 'Raiders, Raid Leads, Trials and Officers. One character per member.',
  filterLabel: (plural: string) => `Filter ${plural}`,
  filterPlaceholder: 'Filter by character or member',
  noMatch: (role: string, query: string) => `No ${role} matches “${query}”.`,
  done: 'Done',
  otherPicked: (name: string, role: string) => `${name} is picked as ${role}`,
  overBox: (n: number, plural: string, slots: number) =>
    `${n} core ${plural} for ${slots} ${slots === 1 ? 'slot' : 'slots'}. Core members always get in, so ${plural} will be over by ${n - slots}.`,
  removeAsk: (member: string, character: string) => `${member} is Tentative. Removing ${character} moves them to stand-by.`,
  keep: 'Keep',
  remove: 'Remove',
  roles: { tank: { plural: 'Tanks', singular: 'Tank' }, healer: { plural: 'Healers', singular: 'Healer' }, dps: { plural: 'DPS', singular: 'DPS' } },
  ranks: { officer: 'Officer', raid_lead: 'Raid Lead', raider: 'Raider', trial: 'Trial', social: 'Social' },
};

export function scheduledToast(name: string, weekday: string, followUpWeekday?: string): string {
  return `Scheduled ${followUpWeekday ? `${weekday} and ${followUpWeekday}` : weekday} — ${name}`;
}

/** Heatmap window rows link here so a window becomes a raid in one step. */
export const SCHEDULE_FROM_WINDOW = 'Schedule';
export const SAVE_FAILED = "Couldn't save that — try again.";

/** The month grid and the List / Month toggle (SYNC-SPEC §9.4). */
export const MONTH = {
  view: 'View',
  list: 'List',
  month: 'Month',
  previous: 'Previous month',
  next: 'Next month',
  today: 'Today',
  days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  answered: 'you answered',
  cancelled: 'cancelled',
};
