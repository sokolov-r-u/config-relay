export const maxPollingIntervalMinutes = 366 * 24 * 60;

export function minutesOfDay(value) {
  if (typeof value !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function validatePollingPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'Policy must be a JSON object' };
  }
  const baseIntervalMinutes = value.baseIntervalMinutes;
  if (!Number.isSafeInteger(baseIntervalMinutes) || baseIntervalMinutes < 1) {
    return { error: 'baseIntervalMinutes must be a positive integer' };
  }
  if (baseIntervalMinutes > maxPollingIntervalMinutes) {
    return { error: `baseIntervalMinutes must be at most ${maxPollingIntervalMinutes}` };
  }
  const windows = value.windows === undefined ? [] : value.windows;
  if (!Array.isArray(windows)) return { error: 'windows must be an array' };
  const segments = [];
  for (let index = 0; index < windows.length; index++) {
    const window = windows[index];
    const label = `Window ${index + 1}`;
    if (!window || typeof window !== 'object' || Array.isArray(window)) {
      return { error: `${label} must be an object` };
    }
    const start = minutesOfDay(window.start);
    if (start === null) return { error: `${label} start must use HH:MM` };
    const end = minutesOfDay(window.end);
    if (end === null) return { error: `${label} end must use HH:MM` };
    if (start === end) return { error: `${label} must not start and end at the same time` };
    const intervalMinutes = window.intervalMinutes;
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1) {
      return { error: `${label} intervalMinutes must be a positive integer` };
    }
    if (intervalMinutes > maxPollingIntervalMinutes) {
      return { error: `${label} intervalMinutes must be at most ${maxPollingIntervalMinutes}` };
    }
    if (start < end) {
      segments.push([start, end]);
    } else {
      segments.push([start, 24 * 60]);
      if (end > 0) segments.push([0, end]);
    }
  }
  segments.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let coveredUntil = 0;
  for (const [start, end] of segments) {
    if (start < coveredUntil) return { error: 'Polling windows must not overlap' };
    if (end > coveredUntil) coveredUntil = end;
  }
  return { policy: value };
}
