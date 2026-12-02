// R-06 optional person fields: language + contact.
//
// Pure-function coverage for src/contact.mjs and the normalizePerson guard:
//   - WhatsApp from wa.me / api.whatsapp.com?phone= / "WhatsApp +…"
//   - email regex
//   - explicit international phone + tel: href
//   - false positives: year / VIN / Facebook uid / unlabeled local numbers
//   - omission when nothing is found
//   - language from script markers and word markers, never a random guess

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractContact, inferLanguage } from '../src/contact.mjs';
import { normalizePerson } from '../src/params.mjs';

/* ------------------------------------------------------------------ */
/* contact                                                             */
/* ------------------------------------------------------------------ */

test('contact: extracts WhatsApp from a wa.me link in text', () => {
  assert.deepEqual(
    extractContact({ texts: ['DM me https://wa.me/2348031234567 for details'] }),
    { whatsapp: '+2348031234567' },
  );
});

test('contact: extracts WhatsApp from a wa.me href', () => {
  assert.deepEqual(
    extractContact({ hrefs: ['https://wa.me/2348031234567'] }),
    { whatsapp: '+2348031234567' },
  );
});

test('contact: extracts WhatsApp from api.whatsapp.com/send?phone=', () => {
  assert.deepEqual(
    extractContact({ texts: ['https://api.whatsapp.com/send?phone=2348031234567&text=hello'] }),
    { whatsapp: '+2348031234567' },
  );
});

test('contact: extracts WhatsApp from "WhatsApp +234 …" text', () => {
  assert.deepEqual(
    extractContact({ texts: ['WhatsApp +234 803 123 4567 for price'] }),
    { whatsapp: '+2348031234567' },
  );
});

test('contact: extracts and lowercases an email', () => {
  assert.deepEqual(
    extractContact({ texts: ['Mail Sales@Example.COM today'] }),
    { email: 'sales@example.com' },
  );
});

test('contact: extracts an explicit international phone from text', () => {
  assert.deepEqual(
    extractContact({ texts: ['Call +234 809 999 9999 now'] }),
    { phone: '+2348099999999' },
  );
});

test('contact: extracts phone from a tel: href', () => {
  assert.deepEqual(
    extractContact({ hrefs: ['tel:+2348099999999'] }),
    { phone: '+2348099999999' },
  );
});

test('contact: a WhatsApp number does not also become phone', () => {
  assert.deepEqual(
    extractContact({ texts: ['WhatsApp +234 803 123 4567'] }),
    { whatsapp: '+2348031234567' },
  );
});

test('contact: deduplicates repeated numbers and emails', () => {
  assert.deepEqual(
    extractContact({
      texts: [
        'sales@example.com / sales@example.com',
        'Call +2348099999999 or +2348099999999',
      ],
      hrefs: ['tel:+2348099999999'],
    }),
    { phone: '+2348099999999', email: 'sales@example.com' },
  );
});

test('contact: ignores years, VINs and Facebook uids', () => {
  assert.equal(
    extractContact({
      texts: ['2019 Toyota Camry, VIN LVGDA46A9MG123456, profile 100012345678901'],
    }),
    null,
  );
});

test('contact: ignores an unlabeled local number without a country code', () => {
  assert.equal(extractContact({ texts: ['Call 0803 123 4567 today'] }), null);
  assert.equal(extractContact({ hrefs: ['tel:08031234567'] }), null);
});

test('contact: omits the field entirely when nothing is found', () => {
  assert.equal(extractContact({ texts: ['Beautiful sunsets and good food'] }), null);
  assert.equal(extractContact({ texts: [], hrefs: [] }), null);
});

/* ------------------------------------------------------------------ */
/* language                                                            */
/* ------------------------------------------------------------------ */

test('language: detects English from two or more markers', () => {
  assert.equal(inferLanguage(['Car dealer in Lagos | Tokunbo cars']), 'en');
});

test('language: detects script-based languages', () => {
  assert.equal(inferLanguage(['二手车出口商 批发']), 'zh');
  assert.equal(inferLanguage(['Автомобили на продажу']), 'ru');
  assert.equal(inferLanguage(['سيارات للبيع']), 'ar');
});

test('language: detects French from word markers', () => {
  assert.equal(inferLanguage(['Voiture à vendre, prix intéressant']), 'fr');
});

test('language: returns null when the text is not confidently identifiable', () => {
  assert.equal(inferLanguage(['Beautiful sunsets and good food']), null);
  assert.equal(inferLanguage([]), null);
  assert.equal(inferLanguage(['']), null);
});

/* ------------------------------------------------------------------ */
/* normalizePerson guards                                              */
/* ------------------------------------------------------------------ */

test('normalizePerson: keeps valid optional fields in a stable shape', () => {
  const person = normalizePerson({
    uid: '1',
    leadType: 'dealer',
    confidence: 0.8,
    language: 'EN',
    contact: {
      phone: '+2348099999999',
      whatsapp: '+2348031234567',
      email: 'Sales@Example.com',
    },
  });
  assert.equal(person.language, 'en');
  assert.deepEqual(person.contact, {
    phone: '+2348099999999',
    whatsapp: '+2348031234567',
    email: 'sales@example.com',
  });
});

test('normalizePerson: drops invalid optional fields instead of guessing', () => {
  const person = normalizePerson({
    uid: '1',
    leadType: 'dealer',
    confidence: 0.8,
    language: 'english',
    contact: { phone: '08031234567', whatsapp: 'n/a', email: 'not-an-email' },
  });
  assert.equal('language' in person, false);
  assert.equal('contact' in person, false);
});

test('normalizePerson: omits empty optional fields', () => {
  const person = normalizePerson({ uid: '1', leadType: 'dealer', confidence: 0.8 });
  assert.equal('language' in person, false);
  assert.equal('contact' in person, false);
});
