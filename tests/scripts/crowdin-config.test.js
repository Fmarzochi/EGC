/**
 * Regression guard for crowdin.yml and the Crowdin Sync workflow.
 *
 * The Crowdin project targets hundreds of languages, many of them regional
 * variants of the ones this repository ships (pt-PT and pt-BR, es-ES and
 * twenty other es-*, fr-CA, de-AT, ar-EG and so on; confirmed live via the
 * API on 2027-01-01, when the AI pre-translation had filled 53 of them). The
 * translation path uses %locale%, which gives every language a folder of its
 * own, with a languages_mapping entry for the one Crowdin language each
 * shipped folder comes from (es-ES for es, pt-BR for pt, the code itself for
 * the rest); a variant lands in an untracked folder the workflow drops.
 * %two_letters_code% collapsed every variant onto the shipped folder, so the
 * last one exported won (see issue #483 and PRs #988, #991, #992, #998,
 * #1000 and #1039 for the earlier attempts at this config; the %locale%
 * trial of 2026-08-02 had no mapping, which is why it broke pt and es).
 *
 * upload_translations must also stay false on both crowdin/github-action
 * steps: re-enabling it reintroduces the paragraph-duplication and
 * link-feedback-loop bugs fixed in #1039, because Crowdin cannot
 * sentence-split Chinese text.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CROWDIN_YML = path.join(__dirname, '..', '..', 'crowdin.yml');
const SYNC_WORKFLOW = path.join(__dirname, '..', '..', '.github', 'workflows', 'crowdin-sync.yml');
const TRANSLATIONS_DIR = path.join(__dirname, '..', '..', 'translations');

// The Crowdin language each two-letter folder is exported from: the project
// registers these two languages by region only.
const REGION_OF_FOLDER = { es: 'es-ES', pt: 'pt-BR' };

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

// The languages_mapping entries of crowdin.yml, Crowdin language to folder,
// read the way the workflow reads them: one indented `id: folder` line each.
function readMapping(crowdinYml) {
  const mapping = {};
  for (const match of crowdinYml.matchAll(/^ {8}([A-Za-z-]+): ([A-Za-z-]+)$/gm)) {
    mapping[match[1]] = match[2];
  }
  return mapping;
}

function runTests() {
  console.log('\n=== Testing crowdin.yml / crowdin-sync.yml config ===\n');

  let passed = 0;
  let failed = 0;

  const crowdinYml = fs.readFileSync(CROWDIN_YML, 'utf8');
  const syncWorkflow = fs.readFileSync(SYNC_WORKFLOW, 'utf8');
  const translationDirs = fs.readdirSync(TRANSLATIONS_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();

  if (test('crowdin.yml exports by %locale%, so a regional variant never lands on a shipped folder', () => {
    assert.ok(
      crowdinYml.includes('/translations/%locale%/README.md'),
      'the translation path must use %locale%: %two_letters_code% collapses every regional variant onto the two-letter folder'
    );
    assert.ok(
      !crowdinYml.includes('%two_letters_code%'),
      'crowdin.yml must not reference %two_letters_code% at all'
    );
    assert.ok(/languages_mapping:\s*\n\s*locale:\s*\n/.test(crowdinYml), 'the mapping must be given for the locale placeholder');
  })) passed++; else failed++;

  if (test('crowdin.yml maps exactly one Crowdin language onto each shipped folder', () => {
    const mapping = readMapping(crowdinYml);
    const folders = Object.values(mapping).sort();
    assert.deepStrictEqual(folders, translationDirs, 'every shipped folder has one mapping entry, and no entry points elsewhere');
    for (const [folder, language] of Object.entries(REGION_OF_FOLDER)) {
      assert.strictEqual(mapping[language], folder, `${folder} must come from ${language}`);
    }
    for (const [language, folder] of Object.entries(mapping)) {
      if (!(folder in REGION_OF_FOLDER)) assert.strictEqual(language, folder, `${folder} must come from the language of the same code`);
    }
  })) passed++; else failed++;

  if (test('crowdin-sync.yml pre-translates the mapped Crowdin language of each shipped folder, in both steps', () => {
    assert.ok(
      syncWorkflow.includes('find translations -mindepth 1 -maxdepth 1 -type d'),
      'the pre-translation must be limited to the languages the repository ships: adding a language is a decision, not a download'
    );
    const mappingReads = syncWorkflow.split('\n').filter(line => line.includes('crowdin.yml') && line.includes('from_entries'));
    assert.strictEqual(mappingReads.length, 2, 'the engine step and the AI step both read the mapping from crowdin.yml');
    const selections = syncWorkflow.split('\n').filter(line => line.includes('$mapping[.] // .'));
    assert.strictEqual(selections.length, 2, 'both steps pick the mapped language of each folder, or the folder code when none is mapped');
    assert.ok(
      syncWorkflow.includes('if [ -z "$(git ls-files "$dir")" ]'),
      'a language directory the repository does not track must be dropped after the download'
    );
  })) passed++; else failed++;

  if (test('crowdin-sync.yml keeps upload_translations: false on every crowdin/github-action step', () => {
    const uploadTranslationsValues = [...syncWorkflow.matchAll(/upload_translations:\s*(\S+)/g)].map(m => m[1]);
    assert.ok(
      uploadTranslationsValues.length > 0,
      'expected at least one upload_translations setting in the workflow'
    );
    for (const value of uploadTranslationsValues) {
      assert.strictEqual(
        value,
        'false',
        'upload_translations must stay false everywhere -- re-enabling it reintroduces the #1039 paragraph-duplication/link-feedback-loop bugs'
      );
    }
  })) passed++; else failed++;

  if (test('crowdin-sync.yml keeps the post-download zh -> zh-CN normalization step', () => {
    // Exact substrings, not just "translations/zh" -- that's a prefix of
    // "translations/zh-CN" and would match even if the actual rename logic
    // below were deleted, since "translations/zh-CN" appears unconditionally
    // elsewhere in the file (e.g. mkdir -p translations/zh-CN).
    assert.ok(
      syncWorkflow.includes('if [ -d translations/zh ]'),
      'the directory check for the un-renamed zh/ download must stay'
    );
    assert.ok(
      syncWorkflow.includes('rm -rf translations/zh'),
      'the cleanup of the un-renamed zh/ directory must stay'
    );
  })) passed++; else failed++;

  if (test('translations/ has the expected two-letter directories for region-registered languages', () => {
    for (const expected of ['pt', 'es', 'zh-CN']) {
      assert.ok(
        translationDirs.includes(expected),
        `expected translations/${expected}/ to exist`
      );
    }
    for (const unexpected of ['pt-PT', 'pt-BR', 'es-ES', 'zh']) {
      assert.ok(
        !translationDirs.includes(unexpected),
        `translations/${unexpected}/ should not exist -- a region-coded directory here means the mapping regressed`
      );
    }
  })) passed++; else failed++;

  if (test('crowdin-sync.yml names the files and only project languages in the pre-translation request, fails loudly when it is refused, and only warns when the job is still running', () => {
    assert.ok(
      syncWorkflow.includes('fileIds: $files'),
      'the pre-translation request must carry fileIds: the API refuses a request without them, and that refusal stayed hidden behind a warning for months'
    );
    assert.ok(
      syncWorkflow.includes('.data.targetLanguageIds'),
      'the languages must be read from the project: an MT pair the project does not target is refused too'
    );
    const postLine = syncWorkflow.split('\n').find(line => line.includes('/pre-translations" -d "$body"'));
    assert.ok(postLine, 'the pre-translation POST must send the body built from the project');
    assert.ok(!postLine.includes("|| echo '{}'"), 'the pre-translation POST must not swallow its failure into an empty object');
    assert.ok(
      /Pre-translation request refused[^\n]*\n\s+exit 1/.test(syncWorkflow),
      'a refused pre-translation must fail the run instead of skipping with a warning'
    );
    for (const [pattern, what] of [
      [/Crowdin refused GET[^\n]*\n\s+exit 1/, 'a lookup of the engine, the project or the files that the API refuses'],
      [/Pre-translation ended as \$status[^\n]*\n\s+exit 1/, 'a pre-translation that ends failed or canceled'],
    ]) {
      assert.ok(pattern.test(syncWorkflow), `${what} must fail the run, not skip with a warning`);
    }
    // A job still running when the wait is over goes on in Crowdin by itself
    // (the AI job took 13 and 46 minutes on 31 December and 1 January and
    // finished both times), so the run warns and downloads what is complete
    // instead of failing and exporting nothing.
    // The line ending is left open: a Windows checkout writes CRLF.
    for (const minutes of ['six', 'ten']) {
      const pattern = new RegExp(`::warning::Pre-translation still \\$status after ${minutes} minutes[^\\n]*\\n\\s+fi\\r?\\n`);
      assert.ok(pattern.test(syncWorkflow), `a pre-translation still running after ${minutes} minutes must warn and let the download run`);
    }
    assert.ok(!/did not finish within[^\n]*\n\s+exit 1/.test(syncWorkflow), 'a slow pre-translation must not fail the run');
    const lookups = syncWorkflow.split('\n').filter(line => line.includes('curl -sf') && line.includes("|| echo '{}'"));
    assert.deepStrictEqual(lookups, [], 'no API lookup may swallow its failure into an empty object');
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
