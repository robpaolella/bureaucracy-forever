/** Copy for the roster page (docs/04 § Roster, docs/03 § Empty states). */

export const ROSTER_HEAD = {
  eyebrow: 'Members',
  title: 'Roster',
  lede: 'Everyone in the guild on Discord, with searchable alts under each main. Class and role filters follow the main. Ranks follow the Discord Raid Lead, Raider and Trial roles. Choose Manage characters on your own row to change your main or add and change your alts.',
};

export const ROSTER_EMPTY = {
  title: 'No one on the roster yet',
  body: 'The roster fills from Discord within a minute of the bot seeing the server.',
};

export const ROSTER_NO_MATCH = 'Nobody matches those filters.';

export const ROSTER_ALTS = (count: number) => `Alts ${count}`;

export const ROSTER_NO_MAIN = 'No main yet';
