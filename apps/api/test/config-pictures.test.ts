// PICTURE_STORE_ADDRESS (config.ts): where the picture store answers, or none.
import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';

const env = { NODE_ENV: 'test', DATABASE_URL: 'postgres://made-up:made-up@127.0.0.1:1/made_up' };
const read = (address?: string) => readConfig(address === undefined ? env : { ...env, PICTURE_STORE_ADDRESS: address }).pictureStore;

describe('PICTURE_STORE_ADDRESS', () => {
  it('is none when absent or empty', () => {
    expect(read()).toBeUndefined();
    expect(read('')).toBeUndefined();
  });

  it('takes http, a host and a port', () => {
    expect(read('http://media-pictures.media.svc.cluster.local:8443')).toBe('http://media-pictures.media.svc.cluster.local:8443');
  });

  it.each(['https://store:8443', 'store:8443', 'http://store', 'http://store:8443/', 'http://store:8443/path', 'http://made:up@store:8443', 'http://store:99999', 'http://store:0', 'http://-store:1', ' http://store:1'])(
    'refuses %s, without repeating it',
    (address) => {
      expect(() => read(address)).toThrow('PICTURE_STORE_ADDRESS must be http://, a host and a port, with no path');
    },
  );
});
