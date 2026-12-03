import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { groupRowStampAtLane } from '../web/group-lane-read.mjs';

const DAY = 86_400;
const LANE = 20_833;

describe('GROUP-ROW-STAMP — a row is never stamped days before its lane', () => {
  it('GRS-01: three days or more before its lane, a row is stamped at its lane day; a day or two is left to the fold; its own day and later stand', () => {
    expect(groupRowStampAtLane((LANE - 4) * DAY + 600, LANE)).toBe(LANE * DAY);
    expect(groupRowStampAtLane((LANE - 30) * DAY, LANE)).toBe(LANE * DAY);
    expect(groupRowStampAtLane((LANE - 3) * DAY + DAY - 1, LANE)).toBe(LANE * DAY);
    expect(groupRowStampAtLane((LANE - 1) * DAY + 80_000, LANE)).toBe((LANE - 1) * DAY + 80_000);
    expect(groupRowStampAtLane((LANE - 2) * DAY + 10, LANE)).toBe((LANE - 2) * DAY + 10);
    expect(groupRowStampAtLane(LANE * DAY + 5, LANE)).toBe(LANE * DAY + 5);
    expect(groupRowStampAtLane((LANE + 1) * DAY, LANE)).toBe((LANE + 1) * DAY);
    expect(groupRowStampAtLane(null, LANE)).toBeNull();
    expect(groupRowStampAtLane(0, LANE)).toBeNull();
    expect(groupRowStampAtLane((LANE - 9) * DAY, undefined)).toBe((LANE - 9) * DAY);
    expect(readFileSync('web/group-lane-read.mjs', 'utf8')).toContain('createdAt: groupRowStampAtLane(row.createdAt, row.epoch), payer: await groupRowPayer(row) });');
  });
});
