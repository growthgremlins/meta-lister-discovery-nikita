import { describe, expect, it } from 'vitest';
import { newId } from '../src/shared/ids.js';
import { FacebookConfigError, parseFacebookConfig, STORE_BG_SCENES } from '../src/worker/facebook_config.js';

const SECRET = 'bogus-value-SECRET-123';
const acc = newId('acc');

describe('parseFacebookConfig', () => {
  it('no variables set means off and inert', () => {
    expect(parseFacebookConfig({ via: undefined, pilotAccount: undefined }, false)).toEqual({ via: 'off', pilotAccountId: undefined, storeBgScene: 'off' });
    expect(parseFacebookConfig({ via: '', pilotAccount: '' }, false)).toEqual({ via: 'off', pilotAccountId: undefined, storeBgScene: 'off' });
    expect(parseFacebookConfig({ via: 'off', pilotAccount: '' }, true).via).toBe('off');
  });

  it('a pilot account with via off is allowed and inert', () => {
    expect(parseFacebookConfig({ via: 'off', pilotAccount: acc }, false)).toEqual({ via: 'off', pilotAccountId: acc, storeBgScene: 'off' });
  });

  it('extension with a pilot account and a configured extension is on', () => {
    expect(parseFacebookConfig({ via: 'extension', pilotAccount: acc }, true)).toEqual({ via: 'extension', pilotAccountId: acc, storeBgScene: 'off' });
  });

  it('extension without a pilot account or without the extension refuses, naming the setting', () => {
    expect(() => parseFacebookConfig({ via: 'extension', pilotAccount: '' }, true)).toThrow('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
    expect(() => parseFacebookConfig({ via: 'extension', pilotAccount: acc }, false)).toThrow('META_LISTER_EXTENSION_');
  });

  it('store-ui (D35, the original Store build through its UI) needs the same pilot account and extension settings', () => {
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc }, true)).toEqual({ via: 'store-ui', pilotAccountId: acc, storeBgScene: 'off' });
    expect(() => parseFacebookConfig({ via: 'store-ui', pilotAccount: '' }, true)).toThrow('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
    expect(() => parseFacebookConfig({ via: 'store-ui', pilotAccount: acc }, false)).toThrow('META_LISTER_EXTENSION_');
  });

  it.each([SECRET, 'ON', 'true', 'Extension', 'Store-UI', 'store_ui', 'storeui'])('an unknown via value %s refuses without echoing it', (v) => {
    const err = (() => { try { parseFacebookConfig({ via: v, pilotAccount: '' }, true); } catch (e) { return e as Error; } })();
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err!.message).toContain('META_LISTER_FACEBOOK_VIA');
    expect(err!.message).not.toContain(v);
  });

  it.each([SECRET, 'job_abc123', 'acc_a b', 'acc_a,acc_b', 'ACC_ABC', `acc_${'a'.repeat(70)}`, 'xacc'])('a bad pilot account %s refuses without echoing it', (v) => {
    const err = (() => { try { parseFacebookConfig({ via: 'off', pilotAccount: v }, true); } catch (e) { return e as Error; } })();
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err!.message).toContain('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
    expect(err!.message).not.toContain(v);
  });

  it('the Store background pin defaults to off and takes a Store scene id only with store-ui', () => {
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, bgScene: undefined }, true).storeBgScene).toBe('off');
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, bgScene: '' }, true).storeBgScene).toBe('off');
    for (const s of STORE_BG_SCENES) expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, bgScene: s }, true).storeBgScene).toBe(s);
    expect(parseFacebookConfig({ via: 'off', pilotAccount: '', bgScene: 'off' }, false).storeBgScene).toBe('off');
    expect(parseFacebookConfig({ via: 'extension', pilotAccount: acc, bgScene: 'off' }, true).storeBgScene).toBe('off');
  });

  it.each(['off', 'extension'])('a non-off Store background pin with via %s refuses', (via) => {
    const err = (() => { try { parseFacebookConfig({ via, pilotAccount: acc, bgScene: 'curb' }, true); } catch (e) { return e as Error; } })();
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err!.message).toContain('META_LISTER_STORE_BG_SCENE');
  });

  it.each([SECRET, 'Curb', 'CURB', 'curb ', 'residential', 'Residential street', 'none', 'enabled', 'curb,lot'])('an unknown Store background pin %s refuses without echoing it', (v) => {
    const err = (() => { try { parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, bgScene: v }, true); } catch (e) { return e as Error; } })();
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err!.message).toContain('META_LISTER_STORE_BG_SCENE');
    expect(err!.message).not.toContain(v);
  });
});

describe('parseFacebookConfig: META_LISTER_FACEBOOK_ACCOUNTS=from-cloud (wkr-fb-accounts-from-cloud, D47)', () => {
  const acc2 = newId('acc');
  const failure = (fn: () => unknown): Error => {
    try { fn(); } catch (e) { return e as Error; }
    throw new Error('expected a FacebookConfigError');
  };

  it.each(['store-ui', 'extension'] as const)('from-cloud with via %s is accepted: no box account list', (via) => {
    expect(parseFacebookConfig({ via, pilotAccount: undefined, pilotAccounts: undefined, accounts: 'from-cloud' }, true)).toEqual({ via, pilotAccountId: undefined, accountsFromCloud: true, storeBgScene: 'off' });
    expect(parseFacebookConfig({ via, pilotAccount: '', pilotAccounts: '', accounts: ' from-cloud ' }, true).accountsFromCloud).toBe(true);
  });

  it('from-cloud keeps the Store background pin allowed with store-ui', () => {
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: '', accounts: 'from-cloud', bgScene: 'curb' }, true)).toEqual({ via: 'store-ui', pilotAccountId: undefined, accountsFromCloud: true, storeBgScene: 'curb' });
    expect(failure(() => parseFacebookConfig({ via: 'extension', pilotAccount: '', accounts: 'from-cloud', bgScene: 'curb' }, true)).message).toContain('META_LISTER_STORE_BG_SCENE');
  });

  it('from-cloud with the old single account or the old list is a config error: set one, not both', () => {
    for (const raw of [
      { via: 'store-ui', pilotAccount: acc, accounts: 'from-cloud' },
      { via: 'store-ui', pilotAccount: '', pilotAccounts: `${acc},${acc2}`, accounts: 'from-cloud' },
      { via: 'extension', pilotAccount: acc, accounts: 'from-cloud' },
      { via: 'off', pilotAccount: '', pilotAccounts: acc, accounts: 'from-cloud' },
    ]) {
      const err = failure(() => parseFacebookConfig(raw, true));
      expect(err).toBeInstanceOf(FacebookConfigError);
      expect(err.message).toContain('META_LISTER_FACEBOOK_ACCOUNTS');
      expect(err.message).toContain('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
      expect(err.message).toContain('set one, not both');
      expect(err.message).not.toContain(acc);
    }
  });

  it.each([undefined, '', 'off'])('from-cloud without a Facebook mode (via %s) is rejected', (via) => {
    const err = failure(() => parseFacebookConfig({ via, pilotAccount: '', accounts: 'from-cloud' }, true));
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err.message).toContain('META_LISTER_FACEBOOK_ACCOUNTS');
    expect(err.message).toContain('META_LISTER_FACEBOOK_VIA');
  });

  it('from-cloud still needs the extension settings', () => {
    expect(failure(() => parseFacebookConfig({ via: 'store-ui', pilotAccount: '', accounts: 'from-cloud' }, false)).message).toContain('META_LISTER_EXTENSION_');
  });

  it.each([SECRET, 'FROM-CLOUD', 'remote', 'on', 'true', 'from_cloud', acc])('an unknown META_LISTER_FACEBOOK_ACCOUNTS value %s refuses without echoing it', (v) => {
    const err = failure(() => parseFacebookConfig({ via: 'store-ui', pilotAccount: '', accounts: v }, true));
    expect(err).toBeInstanceOf(FacebookConfigError);
    expect(err.message).toContain('META_LISTER_FACEBOOK_ACCOUNTS');
    expect(err.message).not.toContain(v);
  });

  it('unset or blank leaves the old settings exactly as before (rollback)', () => {
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, accounts: undefined }, true)).toEqual({ via: 'store-ui', pilotAccountId: acc, storeBgScene: 'off' });
    expect(parseFacebookConfig({ via: 'store-ui', pilotAccount: acc, accounts: '' }, true)).toEqual({ via: 'store-ui', pilotAccountId: acc, storeBgScene: 'off' });
    expect(parseFacebookConfig({ via: 'extension', pilotAccount: '', pilotAccounts: `${acc},${acc2}`, accounts: '' }, true)).toEqual({ via: 'extension', pilotAccountId: undefined, pilotAccountIds: [acc, acc2], storeBgScene: 'off' });
    expect(() => parseFacebookConfig({ via: 'store-ui', pilotAccount: '', accounts: '' }, true)).toThrow('META_LISTER_PILOT_FACEBOOK_ACCOUNT');
  });
});
