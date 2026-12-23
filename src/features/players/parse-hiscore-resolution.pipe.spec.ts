import { describe, expect, it } from 'vitest';
import { ParseHiscoreResolutionPipe } from './parse-hiscore-resolution.pipe';

describe('ParseHiscoreResolutionPipe', () => {
  const pipe = new ParseHiscoreResolutionPipe();

  it('is daily when absent', () => {
    expect(pipe.transform(undefined)).toBe('daily');
  });

  it('accepts daily and weekly', () => {
    expect(pipe.transform('daily')).toBe('daily');
    expect(pipe.transform('weekly')).toBe('weekly');
  });

  it('rejects any other value and a repeated param', () => {
    expect(() => pipe.transform('')).toThrow('Resolution must be one of daily, weekly.');
    expect(() => pipe.transform('Weekly')).toThrow('Resolution must be one of daily, weekly.');
    expect(() => pipe.transform(['daily', 'weekly'])).toThrow('Give resolution at most once.');
  });
});
