export const WEEKLY_DAYS = [
  { day: 1, label: 'Monday', short: 'Mon' },
  { day: 2, label: 'Tuesday', short: 'Tue' },
  { day: 3, label: 'Wednesday', short: 'Wed' },
  { day: 4, label: 'Thursday', short: 'Thu' },
  { day: 5, label: 'Friday', short: 'Fri' },
  { day: 6, label: 'Saturday', short: 'Sat' },
  { day: 0, label: 'Sunday', short: 'Sun' }
];

export const DAY_LABELS = Object.freeze(
  WEEKLY_DAYS.reduce((acc, item) => {
    acc[item.day] = item.label;
    return acc;
  }, {})
);

export function formatDuration(mins) {
  const total = Number(mins || 0);
  if (!Number.isFinite(total) || total <= 0) return '—';
  const hrs = Math.floor(total / 60);
  const rem = total % 60;
  if (hrs === 0) return `${rem} mins`;
  if (rem === 0) return `${hrs}h`;
  return `${hrs}h ${rem}m`;
}
