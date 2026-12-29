// africar.account_register 纯函数测试：
//   node --test skills/africar.account_register/test/lib.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyAuthOutcome,
  decodeMailLink,
  extractActivationCode,
  gmailSearchQueries,
  loadRegistrationCredentials,
  maskEmail,
  normalizeParams,
  pickActivationLink,
} from '../src/lib.mjs';
import { SITES, SITE_IDS, getSiteConfig, siteKeyForHost } from '../src/sites.mjs';

test('all 21 registration sites have signup URLs', () => {
  assert.equal(SITE_IDS.length, 21);
  for (const key of SITE_IDS) {
    const site = SITES[key];
    assert.ok(site.signUpUrl.endsWith('/users/sign_up?type=email'), `${key} signup url`);
    assert.ok(site.signInUrl.endsWith('/users/sign_in?type=email'), `${key} signin url`);
    assert.equal(siteKeyForHost(`www.${site.domain}`), key);
  }
  assert.equal(getSiteConfig('voitures.ci').key, 'voituresci');
});

test('normalizeParams validates site/email and applies defaults', () => {
  const p = normalizeParams({ site: 'carsugu', email: 'ops@example.com' });
  assert.equal(p.site, 'carsugu');
  assert.equal(p.email, 'ops@example.com');
  assert.equal(p.name, '刘红');
  assert.equal(p.accountRef, 'africar-carsugu');
  assert.equal(p.gmailProfile, 'gmail-main');
  assert.equal(p.autoActivate, true);
  assert.equal(p.headless, false);
  assert.equal(p.leaveOpen, true);
  assert.equal(p.activationTimeoutSec, 120);
  assert.equal(p.timeoutMs, 300000);

  assert.throws(() => normalizeParams({ site: 'cari-ao', email: 'ops@example.com' }), /site must be one of/);
  assert.throws(() => normalizeParams({ site: 'carsugu', email: 'not-an-email' }), /not a valid address/);
  assert.throws(() => normalizeParams({ site: 'carsugu', email: 'ops@example.com', accountRef: '../x' }), /accountRef/);
});

test('loadRegistrationCredentials prefers own site, then registration, then shared AfriCar entry', () => {
  // Use an isolated OPS_HOME temp file via OPS_SITE_CREDENTIALS.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'africar-reg-'));
  const file = path.join(dir, 'sites.json');
  fs.writeFileSync(file, JSON.stringify({
    carisowo: { username: 'ops@example.com', password: 'shared-pw' },
    registration: { username: 'reg@example.com', password: 'reg-pw' },
    carsugu: { username: 'ops@example.com', password: 'own-pw' },
  }));
  const env = { OPS_SITE_CREDENTIALS: file, OPS_HOME: dir };
  const home = dir;

  const own = loadRegistrationCredentials({ site: 'carsugu', email: 'ops@example.com', env, home });
  assert.deepEqual({ u: own.username, p: own.password }, { u: 'ops@example.com', p: 'own-pw' });
  assert.equal(own.source, 'sites.json[carsugu]');

  const reg = loadRegistrationCredentials({ site: 'carsuq', email: 'reg@example.com', env, home });
  assert.deepEqual({ u: reg.username, p: reg.password }, { u: 'reg@example.com', p: 'reg-pw' });
  assert.equal(reg.source, 'sites.json[registration]');

  const shared = loadRegistrationCredentials({ site: 'carsuq', email: 'ops@example.com', env, home });
  // registration beats shared when present
  assert.equal(shared.password, 'reg-pw');

  fs.writeFileSync(file, JSON.stringify({
    carisowo: { username: 'ops@example.com', password: 'shared-pw' },
    facebook: { username: 'ops@example.com', password: 'fb-pw' },
  }));
  const fallback = loadRegistrationCredentials({ site: 'carsuq', email: 'ops@example.com', env, home });
  assert.equal(fallback.password, 'shared-pw');
  assert.equal(fallback.source, 'sites.json[carisowo]');
  // Never fall back to a non-AfriCar site's password.
  assert.equal(loadRegistrationCredentials({ site: 'carsuq', email: 'other@example.com', env, home }), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('classifyAuthOutcome recognizes submit outcomes', () => {
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/dashboard',
      bodyText: 'Signé avec succès. Déconnexion',
      signOutLink: true,
      hasPasswordField: false,
      hasLoginForm: false,
    }).kind,
    'logged_in',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users',
      bodyText: "Créer un compte gratuit Adresse e-mail n'est pas disponible",
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'email_taken',
  );
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users/sign_in',
      bodyText: 'Un e-mail de confirmation vous a été envoyé. Vérifiez votre boîte mail.',
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'confirmation_required',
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
      url: 'https://www.carisowo.com/fr/users/sign_up',
      bodyText: 'Cliquez sur le lien envoyé par email pour confirmer votre adresse',
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'confirmation_required',
  );
  // A Cloudflare challenge rendered at /dashboard must not be mistaken for logged in.
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.mobili.ml/fr/dashboard',
      bodyText: 'www.mobili.ml 正在进行安全验证 本网站使用安全服务防护恶意自动程序',
      signOutLink: false,
      hasPasswordField: false,
      hasLoginForm: false,
    }).kind,
    'need_human',
  );
  // Signup page labels alone (“Confirmer le mot de passe”) must not look like confirmation email.
  assert.equal(
    classifyAuthOutcome({
      url: 'https://www.carsugu.com/fr/users',
      bodyText: "Créer un compte gratuit Prénom Adresse e-mail Mot de passe Confirmer le mot de passe J'accepte les termes et conditions",
      signOutLink: false,
      hasPasswordField: true,
      hasLoginForm: true,
    }).kind,
    'form_error',
  );
});

test('pickActivationLink only trusts links on the target site domain', () => {
  const config = { domain: 'carsugu.com' };
  const links = [
    { href: 'https://www.facebook.com/sharer', text: 'Share' },
    { href: 'https://www.carsugu.com/fr/p/conditions', text: 'Conditions' },
    { href: 'https://www.carsugu.com/fr/users/unsubscribe?token=abc', text: 'Se désinscrire' },
    { href: 'https://www.carsugu.com/fr/users/confirmation?confirmation_token=abc123', text: 'Confirmer mon adresse e-mail' },
    { href: 'https://carsugu.com/fr/newsletter', text: 'Newsletter' },
  ];
  const picked = pickActivationLink(links, config);
  assert.equal(picked.href, 'https://www.carsugu.com/fr/users/confirmation?confirmation_token=abc123');
  assert.ok(picked.score >= 150);
  assert.equal(pickActivationLink([{ href: 'https://evil.example/confirm' }], config), null);
});

test('decodeMailLink decodes entities and Google redirects', () => {
  assert.equal(
    decodeMailLink('https://www.carsugu.com/fr/users/confirmation?confirmation_token=a&amp;b=1').href,
    'https://www.carsugu.com/fr/users/confirmation?confirmation_token=a&b=1',
  );
  assert.equal(
    decodeMailLink('https://www.google.com/url?q=https%3A%2F%2Fwww.carsugu.com%2Ffr%2Fusers%2Fconfirmation%3Fconfirmation_token%3Dxyz&source=gmail').href,
    'https://www.carsugu.com/fr/users/confirmation?confirmation_token=xyz',
  );
  assert.equal(decodeMailLink('javascript:alert(1)'), null);
});

test('extractActivationCode finds verification codes without phone numbers', () => {
  assert.equal(extractActivationCode('Votre code de vérification est 482913. Merci.'), '482913');
  assert.equal(extractActivationCode('Code: 123456'), '123456');
  assert.equal(extractActivationCode('Appelez le +226 70 12 34 56'), null);
});

test('gmailSearchQueries includes domain, site name and Africar sender', () => {
  const [primary, fallback] = gmailSearchQueries(SITES.carsugu);
  assert.match(primary, /in:anywhere newer_than:2d/);
  assert.match(primary, /from:carsugu\.com/);
  assert.match(primary, /"CarSugu"/);
  assert.match(primary, /from:africargroup\.com/);
  assert.match(fallback, /carsugu\.com/);
});

test('maskEmail hides most of the local part', () => {
  assert.equal(maskEmail('liuhong1.happy@gmail.com'), 'l***y@gmail.com');
  assert.equal(maskEmail('a@b.com'), 'a@b.com');
});
