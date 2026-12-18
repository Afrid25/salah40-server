/** The two funds the campaign keeps. There are no others, and none can be added from the app. */
export const FUNDS = ['TABARRUK', 'PRIZE'];
export const ENTRY_TYPES = ['IN', 'OUT'];
/** In whole taka. Large enough for any real gift or prize, small enough that a slipped zero is caught. */
export const MAX_AMOUNT = 10_000_000;
export const MAX_NOTE = 200;
/** A giver's name, and what an incoming entry says it is ("400 pieces of chocolate"). */
export const MAX_DONOR = 60;
export const MAX_DESCRIPTION = 60;
/** The most entries one report or list returns. */
export const MAX_LISTED = 2000;
export const RECENT_ENTRIES = 5;

export const NOTICE_TITLE_MAX = 80;
export const NOTICE_BODY_MAX = 500;
export const NOTICES_SHOWN = 20;
