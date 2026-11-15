const assert = require('node:assert/strict');
const test = require('node:test');
const { LanguageMode } = require('../dist-electron/electron/languageMode.js');

test('foreign speech and technical terms never change the default language', () => {
  const mode = new LanguageMode();

  assert.deepEqual(mode.handleFinishedInput('React ve TypeScript ile bir Electron uygulaması yazıyorum.'), {
    type: 'none',
  });
  assert.deepEqual(mode.handleFinishedInput('Please explain how the Web Audio API works.'), {
    type: 'none',
  });
  assert.deepEqual(mode.snapshot, {
    activeLanguage: 'tr-TR',
    pendingLanguageChange: null,
  });
});

test('a rejected English request remains Turkish', () => {
  const mode = new LanguageMode();

  assert.deepEqual(mode.handleFinishedInput('Dili İngilizce yap.'), {
    type: 'request',
    target: 'en-US',
  });
  assert.equal(mode.snapshot.activeLanguage, 'tr-TR');
  assert.equal(mode.snapshot.pendingLanguageChange, 'en-US');

  assert.deepEqual(mode.handleFinishedInput('Hayır.'), {
    type: 'cancelled',
    active: 'tr-TR',
  });
  assert.deepEqual(mode.snapshot, {
    activeLanguage: 'tr-TR',
    pendingLanguageChange: null,
  });
});

test('language changes only after the next response explicitly confirms it', () => {
  const mode = new LanguageMode();

  mode.handleFinishedInput('İngilizce konuş.');
  assert.deepEqual(mode.handleFinishedInput('Evet, değiştir.'), {
    type: 'confirmed',
    previous: 'tr-TR',
    active: 'en-US',
  });
  assert.equal(mode.snapshot.activeLanguage, 'en-US');

  mode.handleFinishedInput('Türkçe konuş.');
  assert.deepEqual(mode.handleFinishedInput('Yes.'), {
    type: 'confirmed',
    previous: 'en-US',
    active: 'tr-TR',
  });
  assert.equal(mode.snapshot.activeLanguage, 'tr-TR');
});

test('an ambiguous reply or topic change cancels a pending request', () => {
  const mode = new LanguageMode();

  mode.handleFinishedInput('Dili İngilizce yap.');
  assert.deepEqual(mode.handleFinishedInput('Bugün hava nasıl?'), {
    type: 'cancelled',
    active: 'tr-TR',
  });
  assert.equal(mode.snapshot.pendingLanguageChange, null);
});
