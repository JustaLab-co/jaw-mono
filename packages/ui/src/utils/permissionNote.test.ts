import { describe, it, expect } from 'vitest';

import { feeRefillData } from './permissionNote';

describe('feeRefillData', () => {
  it.each([null, undefined])('is undefined for a grant that failed with %s', (error) => {
    expect(feeRefillData(error)).toBeUndefined();
  });
});
