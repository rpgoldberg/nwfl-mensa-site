import { describe, expect, it } from 'vitest';
import { PASSWORD_NOTE } from './password-note';

describe('the password note (S2, PASSKEY-NOTE)', () => {
  it('says, in plain words, what to sign in with, and never asks for the American Mensa password', () => {
    expect(PASSWORD_NOTE.lead).toBe('This is not your American Mensa password.');
    expect(PASSWORD_NOTE.rest).toBe('Use what you set up for this site: your passkey, or your password.');
    expect(`${PASSWORD_NOTE.lead} ${PASSWORD_NOTE.rest}`).toBe('This is not your American Mensa password. Use what you set up for this site: your passkey, or your password.');
    expect(Object.isFrozen(PASSWORD_NOTE)).toBe(true);
  });

  it('says where to write when a passkey or password is lost: the address, as text and as the link it shows', () => {
    expect(PASSWORD_NOTE.lost).toBe('Lost your passkey or password? Email');
    expect(PASSWORD_NOTE.address).toBe('admin@nwflmensa.us');
    expect(PASSWORD_NOTE.lostText).toBe('Lost your passkey or password? Email admin@nwflmensa.us');
    expect(PASSWORD_NOTE.lostHref).toBe('mailto:admin@nwflmensa.us');
  });
});
