/**
 * scripts/ci/validate-translation-structure.js run as a process, as the CI
 * runs it, against a scratch root named by EGC_TRANSLATIONS_ROOT with the
 * languages EGC_TRANSLATION_LANGUAGES names: the outline of a translation
 * parallel to the README passes, a dropped, an added or a reordered heading
 * is reported with its position, a translation that is missing or cannot be
 * read is reported, and a root without a README, without translations or
 * with a README without headings ends the way the validator says.
 *
 * Run with: node tests/ci/validate-translation-structure.test.js
 */

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'ci', 'validate-translation-structure.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

console.log('\n=== Testing validate-translation-structure.js against a scratch root ===\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-translation-structure-'));
let roots = 0;

// A scratch root of its own for a case: a README with the lines given and
// one translation per language, each with its lines.
function scratchRoot({ readme, translations = {} }) {
  roots += 1;
  const dir = path.join(root, `root-${roots}`);
  fs.mkdirSync(dir, { recursive: true });
  if (readme !== null) fs.writeFileSync(path.join(dir, 'README.md'), `${readme.join('\n')}\n`);
  for (const [language, lines] of Object.entries(translations)) {
    const languageDir = path.join(dir, 'translations', language);
    fs.mkdirSync(languageDir, { recursive: true });
    if (lines !== null) fs.writeFileSync(path.join(languageDir, 'README.md'), `${lines.join('\n')}\n`);
  }
  return dir;
}

function runValidator(dir, languages) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: { ...process.env, EGC_TRANSLATIONS_ROOT: dir, EGC_TRANSLATION_LANGUAGES: languages.join(',') },
  });
}

const README = ['# Title', '', '## Intro', 'text', '```', '## Inside a fence, not a heading', '```', '## Install', '### Sub A', '#### Deeper, not part of the outline', '## Outro'];

try {
  test('translations whose outline is parallel to the README pass, with the count of files and headings, whatever their text says', () => {
    const dir = scratchRoot({
      readme: README,
      translations: {
        es: ['## Introducción', '## Instalación', '### Sub A traducida', '## Cierre'],
        'pt-BR': ['## Introdução', '## Instalação', '### Sub A', '## Fim'],
      },
    });
    const result = runValidator(dir, ['es', ' pt-BR ']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), 'Validated heading structure for 2 translation files against README.md (4 headings)', 'the fenced line and the deeper heading are not part of the outline');
    assert.strictEqual(result.stderr, '');
  });

  test('a heading the translation dropped is reported at its position in the source, with its level and text', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '## Instalación', '## Cierre'] } });
    const result = runValidator(dir, ['es']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /ERROR: translations\/es\/README\.md - Heading structure diverges from README\.md \(source has 4 headings, translation has 3\)/);
    assert.match(result.stderr, /MISSING heading at source position 2: ### "Sub A" has no counterpart in translations\/es\/README\.md/);
    assert.ok(!result.stderr.includes('EXTRA heading'), 'nothing was added');
  });

  test('a heading the translation added is reported at its position in the translation', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '### Solo aquí', '## Instalación', '### Sub A', '## Cierre'] } });
    const result = runValidator(dir, ['es']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /EXTRA heading at translation position 1: ### "Solo aquí" in translations\/es\/README\.md has no counterpart in README\.md/);
    assert.ok(!result.stderr.includes('MISSING heading'), 'nothing was dropped');
  });

  test('the same headings in another order are reported as the heading that moved: missing where the source has it, extra where the translation put it', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '### Sub A', '## Instalación', '## Cierre'] } });
    const result = runValidator(dir, ['es']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /source has 4 headings, translation has 4/);
    assert.match(result.stderr, /MISSING heading at source position 1: ## "Install"/);
    assert.match(result.stderr, /EXTRA heading at translation position 3: ## "Cierre"/);
  });

  test('a list that names no language, and a name that is not a language directory, each end with the reason before any file is read', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '## Instalación', '### Sub A', '## Cierre'] } });
    const none = runValidator(dir, ['', ' ']);
    assert.strictEqual(none.status, 1);
    assert.strictEqual(none.stderr.trim(), 'ERROR: EGC_TRANSLATION_LANGUAGES names no language');
    assert.strictEqual(none.stdout, '', 'nothing is validated and nothing passes');
    for (const name of ['..', 'es/../..', 'a\\b']) {
      const outside = runValidator(dir, ['es', name]);
      assert.strictEqual(outside.status, 1, name);
      assert.strictEqual(outside.stderr.trim(), `ERROR: EGC_TRANSLATION_LANGUAGES holds a name that is not a language directory: ${name}`);
      assert.strictEqual(outside.stdout, '', `nothing is validated for ${name}`);
    }
  });

  test('a language named twice is checked once, and importing the module reads nothing from the environment', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '## Instalación', '### Sub A', '## Cierre'] } });
    const twice = runValidator(dir, ['es', 'es', ' es ']);
    assert.strictEqual(twice.status, 0, twice.stderr);
    assert.strictEqual(twice.stdout.trim(), 'Validated heading structure for 1 translation files against README.md (4 headings)');
    const before = process.env.EGC_TRANSLATION_LANGUAGES;
    process.env.EGC_TRANSLATION_LANGUAGES = '..';
    try {
      const helpers = require(SCRIPT);
      assert.strictEqual(typeof helpers.extractHeadings, 'function', 'the helpers load with a malformed list in the environment, and the process goes on');
    } finally {
      if (before === undefined) delete process.env.EGC_TRANSLATION_LANGUAGES;
      else process.env.EGC_TRANSLATION_LANGUAGES = before;
    }
  });

  if (process.platform === 'win32') {
    console.log('  [SKIP] a symbolic link needs a privilege on Windows: the case of a translation that leaves translations/ through a link runs on POSIX systems');
  } else {
    test('a translation that leaves translations/ through a link is refused, so the README cannot count as its own translation', () => {
      const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '## Instalación', '### Sub A', '## Cierre'] } });
      try {
        fs.symlinkSync(dir, path.join(dir, 'translations', 'fr'), 'dir');
      } catch (error) {
        if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
        console.log(`  [SKIP] this runner refuses to make a symbolic link (${error.code})`);
        return;
      }
      const result = runValidator(dir, ['es', 'fr']);
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /ERROR: translations\/fr\/README\.md - Leaves translations\/ through a link/);
      assert.ok(!result.stderr.includes('translations/es/'), 'the real translation is not reported');
    });
  }

  test('a translation that is missing and one that cannot be read are each reported, and the other languages are still checked', () => {
    const dir = scratchRoot({ readme: README, translations: { es: ['## Introducción', '## Instalación', '### Sub A', '## Cierre'], ja: null } });
    // A directory where the file should be: it exists, and reading it fails.
    fs.mkdirSync(path.join(dir, 'translations', 'ko', 'README.md'), { recursive: true });
    const result = runValidator(dir, ['es', 'ja', 'ko']);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /ERROR: translations\/ja\/README\.md - File not found/);
    assert.match(result.stderr, /ERROR: translations\/ko\/README\.md - EISDIR/);
    assert.ok(!result.stderr.includes('translations/es/'), 'the parallel translation is not reported');
  });

  test('a root without a README ends with an error, one without translations is skipped, and a README without headings ends with an error', () => {
    const noReadme = runValidator(scratchRoot({ readme: null, translations: { es: ['## Intro'] } }), ['es']);
    assert.strictEqual(noReadme.status, 1);
    assert.match(noReadme.stderr, /ERROR: README\.md not found at repo root/);
    const noTranslations = runValidator(scratchRoot({ readme: README }), ['es']);
    assert.strictEqual(noTranslations.status, 0);
    assert.strictEqual(noTranslations.stdout.trim(), 'No translations directory found, skipping validation');
    const noHeadings = runValidator(scratchRoot({ readme: ['# Title only', 'prose', '#### too deep'], translations: { es: ['## Intro'] } }), ['es']);
    assert.strictEqual(noHeadings.status, 1);
    assert.match(noHeadings.stderr, /ERROR: README\.md - No ## or ### headings found; nothing to validate translations against/);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
