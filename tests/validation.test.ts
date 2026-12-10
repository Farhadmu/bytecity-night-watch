import { describe, expect, it } from 'vitest';
import {
  getDhakaCalendarDaysDiff,
  getDhakaHour,
  getDhakaHourKey,
  parseCalendarDateDays,
  parseDhakaTimestamp,
  wholeMinutesBetween,
} from '../src/utils/time.js';
import { validateEvent, ValidationError } from '../src/validation/validator.js';

describe('time utilities', () => {
  it('parses valid Dhaka timestamps and rejects invalid ones', () => {
    const t1 = parseDhakaTimestamp('2026-12-10T22:30:00+06:00');
    const t2 = parseDhakaTimestamp('2026-12-10T23:05:00+06:00');
    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();
    expect(wholeMinutesBetween(t1!, t2!)).toBe(35);

    expect(parseDhakaTimestamp('2026-02-30T10:00:00+06:00')).toBeNull();
    expect(parseDhakaTimestamp('2026-12-10T25:00:00+06:00')).toBeNull();
    expect(parseDhakaTimestamp('2026-12-10T22:30:00Z')).toBeNull();
    expect(parseDhakaTimestamp('2026-12-10T22:30:00.123+06:00')).toBeNull();
  });

  it('computes Dhaka hour, hour key, and calendar day differences', () => {
    expect(getDhakaHour('2026-12-10T23:59:59+06:00')).toBe(23);
    expect(getDhakaHour('2026-12-11T00:00:00+06:00')).toBe(0);
    expect(getDhakaHourKey('2026-12-11T00:15:00+06:00')).toBe('2026-12-11 00');
    expect(getDhakaCalendarDaysDiff('2026-12-10T23:20:00+06:00', '2026-12-10')).toBe(0);
    expect(getDhakaCalendarDaysDiff('2026-12-11T00:05:00+06:00', '2026-12-10')).toBe(1);
    expect(parseCalendarDateDays('2026-02-29')).toBeNull(); // 2026 is not leap year
  });
});

describe('event validator', () => {
  const baseCustomer = {
    id: 'C-1',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 100,
    last_active_days: 2,
    avg_monthly_out: 30000,
    home_geo: 'Dhaka',
  };

  it('validates all envelope & transfer fields and ignores unknown fields', () => {
    const evt = validateEvent({
      session_id: 'S-1',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T22:40:00+06:00',
      received_at: '2026-12-10T22:40:02+06:00',
      customer: baseCustomer,
      account_id: 'A-1',
      amount: 5000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'X-1',
        bank: 'DBBL',
        name: 'Shop',
        first_seen: null,
      },
      extra_ignored_field: 12345,
    });
    expect(evt.type).toBe('TRANSFER');
  });

  it('throws proper 400 error codes', () => {
    expect(() => validateEvent(null)).toThrowError(ValidationError);
    try {
      validateEvent(['not-an-object']);
    } catch (e) {
      expect((e as ValidationError).code).toBe('MALFORMED_JSON');
    }

    try {
      validateEvent({
        session_id: 'S-1',
        seq: 2,
        type: 'BOGUS',
        ts: '2026-12-10T22:40:00+06:00',
        received_at: '2026-12-10T22:40:02+06:00',
      });
    } catch (e) {
      expect((e as ValidationError).code).toBe('UNKNOWN_TYPE');
    }

    try {
      validateEvent({
        session_id: 'S-1',
        seq: 2,
        type: 'TRANSFER',
        ts: '2026-12-10T22:40:00+06:00',
        received_at: '2026-12-10T22:40:02+06:00',
        customer: baseCustomer,
        account_id: 'A-1',
        amount: 5000,
        rail: 'NPSB',
        device_id: 'D-1',
        geo: 'Dhaka',
        counterparty: {
          account_id: 'X-1',
          bank: 'DBBL',
          name: 'Shop',
          // first_seen key missing!
        },
      });
    } catch (e) {
      expect((e as ValidationError).code).toBe('MISSING_FIELD');
    }

    try {
      validateEvent({
        session_id: 'S-1',
        seq: 2,
        type: 'BILL_PAY',
        ts: '2026-12-10T22:40:00+06:00',
        received_at: '2026-12-10T22:40:02+06:00',
        customer: baseCustomer,
        account_id: 'A-1',
        amount: -10,
        biller_category: 'ELECTRICITY',
      });
    } catch (e) {
      expect((e as ValidationError).code).toBe('INVALID_FIELD');
    }
  });
});
