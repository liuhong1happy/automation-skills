// africar.account_login 纯函数测试：
//   node --test skills/africar.account_login/test/lib.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildRemoteUiHint,
  classifyAuthOutcome,
  loadStoredCredentials,
  normalizeParams,
  summarizeResults,
} from '../src/lib.mjs';
import { SITES, SITE_IDS, getSiteConfig, siteKeyForHost } from '../src/sites.mjs';

test('all 21 AfriCar sites have dashboard/signin URLs', () => {
  assert.equal(SITE_IDS.length, 21);
  for (const key of SITE_IDS) {
    const site = SITES[key];
    assert.ok(site.signInUrl.endsWith('/users/sign_in?type=email'), `${key} signin url`);
    assert.ok(site.dashboardUrl.endsWith('/dashboard'), `${key} dashboard url`);
    assert.equal(siteKeyForHost(`www.${site.domain}`), key);
  }
  assert.equal(getSiteConfig('voitures.ci').key, 'voituresci');
});

test('normalizeParams defaults to batch check and validates actions/site/accountRef', () => {
  const p = normalizeParams({});
  assert.equal(p.action, 'check');
  assert.equal(p.site, 'all');
  assert.equal(p.sites.length, 21);
  assert.equal(p.headless, false);
  assert.equal(p.autoLogin, true);
  assert.equal(p.verifySeconds, 180);
  assert.equal(p.timeoutMs, 600000);

  const single = normalizeParams({
    action: 'login',
    site: 'carsugu',
    email: 'ops@example.com',
    headless: true,
    verifySeconds: 0,
  });
  assert.equal(single.action, 'login');
  assert.equal(single.site, 'carsugu');
  assert.deepEqual(single.sites, ['carsugu']);
  assert.equal(single.config.accountRef, 'africar-carsugu');
  assert.equal(single.verifySeconds, 0);
  assert.equal(single.headless, true);

  assert.throws(() => normalizeParams({ action: 'logout' }), /action must be/);
  assert.throws(() => normalizeParams({ site: 'cari-ao' }), /site must be/);
  assert.throws(() => normalizeParams({ site: 'carsugu', email: 'bad' }), /not a valid address/);
  assert.throws(() => normalizeParams({ site: 'all', accountRef: 'x' }), /only allowed when site is a single site/);
  assert.throws(() => normalizeParams({ site: 'carsugu', accountRef: '../x' }), /accountRef/);
});

test('loadStoredCredentials prioritizes own site, registration, then shared AfriCar entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'africar-login-'));
  const file = path.join(dir, 'sites.json');
  fs.writeFileSync(file, JSON.stringify({
    carisowo: { username: 'ops@example.com', password: 'shared-pw' },
    registration: { username: 'reg@example.com', password: 'reg-pw' },
    carsugu: { username: 'ops@example.com', password: 'own-pw' },
  }));
  const env = { OPS_SITE_CREDENTIALS: file, OPS_HOME: dir };
  const home = dir;

  const own = loadStoredCredentials({ site: 'carsugu', email: 'ops@example.com', env, home });
  assert.deepEqual({ u: own.username, p: own.password }, { u: 'ops@example.com', p: 'own-pw' });
  assert.equal(own.source, 'sites.json[carsugu]');

  const reg = loadStoredCredentials({ site: 'carsuq', email: 'reg@example.com', env, home });
  assert.deepEqual({ u: reg.username, p: reg.password }, { u: 'reg@example.com', p: 'reg-pw' });

  fs.writeFileSync(file, JSON.stringify({
    carisowo: { username: 'ops@example.com', password: 'shared-pw' },
    facebook: { username: 'ops@example.com', password: 'fb-pw' },
  }));
  const fallback = loadStoredCredentials({ site: 'carsuq', email: 'ops@example.com', env, home });
  assert.equal(fallback.password, 'shared-pw');
  assert.equal(fallback.source, 'sites.json[carisowo]');
  assert.equal(loadStoredCredentials({ site: 'carsuq', email: 'other@example.com', env, home }), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('classifyAuthOutcome distinguishes logged in, logged out, challenge and failures', () => {
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/dashboard',
      bodyText: 'Tableau de bord Déconnexion',
      signOutLink: true,
      hasPasswordField: false,
      hasLoginForm: false,
    }).kind,
    'logged_in',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users/sign_in',
      bodyText: 'Adresse e-mail Mot de passe Connexion',
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'logged_out',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users/sign_in',
      bodyText: 'Login ou mot de passe incorrect.',
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'login_failed',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.mobili.ml/fr/dashboard',
      bodyText: 'www.mobili.ml 正在进行安全验证',
      signOutLink: false,
      hasPasswordField: false,
      hasLoginForm: false,
    }).kind,
    'need_human',
  );
  // 可见的 Turnstile iframe / 挑战标记也判 need_human。
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users/sign_in',
      bodyText: 'Adresse e-mail Mot de passe',
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
      challenge: true,
    }).kind,
    'need_human',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users/sign_in',
      bodyText: 'Too many requests',
      hasPasswordField: true,
    }).kind,
    'rate_limited',
  );
  // 未登录的匿名首页也属于 logged_out，不能误判为已登录。
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr',
      bodyText: 'Voitures populaires',
      signOutLink: false,
      hasPasswordField: false,
      hasLoginForm: false,
    }).kind,
    'logged_out',
  );
});

test('summarizeResults computes counts and top-level status', () => {
  const ok = summarizeResults([
    { status: 'logged_in' },
    { status: 'logged_in' },
  ]);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.loggedInCount, 2);
  assert.equal(ok.loggedOutCount, 0);

  const out = summarizeResults([{ status: 'logged_in' }, { status: 'logged_out' }]);
  assert.equal(out.status, 'login_required');
  assert.equal(out.loggedOutCount, 1);

  const human = summarizeResults([{ status: 'logged_in' }, { status: 'need_human' }]);
  assert.equal(human.status, 'need_human');
  assert.equal(human.needHumanCount, 1);

  const failed = summarizeResults([{ status: 'logged_in' }, { status: 'error' }]);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failedCount, 1);
});

test('buildRemoteUiHint provides observe/act parameters', () => {
  const hint = buildRemoteUiHint({
    site: 'carsugu',
    domain: 'carsugu.com',
    accountRef: 'africar-carsugu',
    url: 'https://www.carsugu.com/fr/users/sign_in',
    step: 'signin_captcha',
  });
  assert.equal(hint.site, 'carsugu');
  assert.equal(hint.accountRef, 'africar-carsugu');
  assert.equal(hint.observeParams.action, 'observe');
  assert.equal(hint.actExample.action, 'act');
  assert.equal(hint.actExample.dryRun, false);
  assert.ok(hint.steps.length >= 3);
});
