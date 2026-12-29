// The Tailwind classes that the popups share, and the focus ring of the bar. Only add classes to these for something that
// they don't set yet: the order of classes doesn't decide which one wins.
const frame = 'grid grid-cols-1 gap-2 rounded-[10px] border border-border bg-popup p-3';
export const flexiblePopup = `${frame} select-none`; // Without a height and rows.
export const calendarPopup = `${frame} h-dvh grid-rows-[auto_1fr_auto]`;
export const popup = `${flexiblePopup} h-dvh grid-rows-[auto_minmax(0,1fr)_auto]`;

export const header = 'flex items-center justify-between';
export const footer = 'flex items-center justify-between border-t border-border pt-1.5';
export const heading = 'text-base font-semibold';
export const content = 'overflow-y-auto scrollbar-thin';
export const buttonGroup = 'flex gap-[3px]';
export const message = 'px-2 py-3 text-center text-muted';
export const details = 'truncate text-xs text-muted';

export const focusRing = 'focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-focus';
const control = `min-h-6 cursor-pointer rounded-sm disabled:cursor-default disabled:opacity-40 ${focusRing}`;
export const plainButton = `${control} enabled:hover:bg-current/12`; // Without padding.
export const button = `${plainButton} px-2`;
export const primaryButton = `${control} bg-accent px-2 text-on-accent enabled:hover:bg-accent-hover`;
// Filled when `aria-pressed` is true.
export const tabButton = `${control} px-2 enabled:not-aria-pressed:hover:bg-current/12 aria-pressed:bg-accent aria-pressed:text-on-accent`;
// A ring with a faint part that goes around, in the color of the text. Needs a size.
export const spinner = 'shrink-0 rounded-full border-2 border-current border-t-current/20 motion-safe:animate-spin';
export const refreshIcon = 'nf nf-md-refresh block text-base';

// A button with an icon that is two lines high, a title, and details below it.
export const itemButton = `${button} relative grid w-full grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2 text-left`;
export const itemIcon = 'row-[1/3] text-base';
export const itemTitle = 'col-[2/-1] truncate';

// A line of a list to manage: an icon that is two lines high, a title, details below it, and two buttons.
export const manageRow = 'grid h-10.5 grid-cols-[16px_minmax(0,1fr)_auto_auto] items-center gap-x-2 pl-2';

export const input = 'h-7.5 w-full rounded-sm border border-border bg-field px-2 text-foreground placeholder:[color:revert] focus-visible:outline focus-visible:outline-focus disabled:opacity-50';
export const select = 'h-6 cursor-pointer rounded-sm border border-border bg-popup px-1 text-ellipsis focus-visible:outline focus-visible:outline-focus';
export const formActions = 'flex justify-center gap-2';
