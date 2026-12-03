import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  parseChangelog,
  validateChangelog,
  formatVersionChangelog
} from './changelog';
import Fs from 'fs';
import Path from 'path';
import OS from 'os';

let testFileCounter = 0;
const testFiles: string[] = [];

function createTestFile(content: string): string {
  const testFile = Path.join(OS.tmpdir(), `changelog-test-${Date.now()}-${testFileCounter++}.md`);
  Fs.writeFileSync(testFile, content);
  testFiles.push(testFile);
  return testFile;
}

function cleanupTestFiles(): void {
  for (const file of testFiles) {
    Fs.rmSync(file, { force: true });
  }
  testFiles.length = 0;
}

describe('parseChangelog', () => {
  afterEach(cleanupTestFiles);

  test('parses version entries with date', () => {
    const testFile = createTestFile(`# Changelog

## v1.0.0 (2025-01-13)

- Added feature A
- Fixed bug B

## v0.9.0 (2025-01-01)

- Initial release
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].version, '1.0.0');
    assert.strictEqual(entries[0].date, '2025-01-13');
    assert.ok(entries[0].content.includes('Added feature A'));
    assert.strictEqual(entries[1].version, '0.9.0');
  });

  test('parses version entries without date', () => {
    const testFile = createTestFile(`## 1.0.0

- Added feature A

## 0.9.0

- Initial release
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].version, '1.0.0');
    assert.strictEqual(entries[0].date, undefined);
    assert.strictEqual(entries[1].version, '0.9.0');
  });

  test('parses unreleased section', () => {
    const testFile = createTestFile(`# Changelog

## Unreleased

- Work in progress

## v1.0.0

- Released feature
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].version, 'unreleased');
    assert.ok(entries[0].content.includes('Work in progress'));
    assert.strictEqual(entries[1].version, '1.0.0');
  });

  test('parses beta/pre-release versions', () => {
    const testFile = createTestFile(`## 1.0.0-beta.1

- Beta release
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].version, '1.0.0-beta.1');
  });

  test('returns empty array for empty file', () => {
    const testFile = createTestFile('');
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 0);
  });

  test('parses alpha and rc versions', () => {
    const testFile = createTestFile(`## v2.0.0-alpha.1

- Alpha changes

## v1.5.0-rc.2

- Release candidate

## v1.0.0-alpha

- Simple alpha
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 3);
    assert.strictEqual(entries[0].version, '2.0.0-alpha.1');
    assert.strictEqual(entries[1].version, '1.5.0-rc.2');
    assert.strictEqual(entries[2].version, '1.0.0-alpha');
  });

  test('parses dates in different formats', () => {
    const testFile = createTestFile(`## v1.3.0 (2025-12-31)

- Standard date

## v1.2.0 (2025/06/15)

- Slash date

## v1.1.0 (Jan 1, 2025)

- Named month

## v1.0.0

- No date
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 4);
    assert.deepStrictEqual(
      entries.map(e => [e.version, e.date]),
      [
        ['1.3.0', '2025-12-31'],
        ['1.2.0', '2025/06/15'],
        ['1.1.0', 'Jan 1, 2025'],
        ['1.0.0', undefined]
      ]
    );
  });

  test('handles file with only title', () => {
    const testFile = createTestFile(`# Changelog

This is a changelog for my project.
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 0);
  });

  test('handles deeply nested version numbers', () => {
    const testFile = createTestFile(`## v1.2.3.4.5

- Deep version

## v0.0.0.0.1

- Very deep
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 2);
  });

  test('handles entries with special markdown', () => {
    const testFile = createTestFile(`## v1.0.0

- Added **bold** feature
- Fixed \`code\` bug
- [Link](https://example.com)
- > Quote
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 1);
    assert.ok(entries[0].content.includes('**bold**'));
    assert.ok(entries[0].content.includes('`code`'));
  });

  test('handles unicode in version content', () => {
    const testFile = createTestFile(`## v1.0.0

- Added 日本語 support
- Fixed émoji 🎉 rendering
- Chinese: 中文支持
`);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 1);
    assert.ok(entries[0].content.includes('日本語'));
    assert.ok(entries[0].content.includes('🎉'));
    assert.ok(entries[0].content.includes('中文支持'));
  });

  test('handles malformed headers gracefully', () => {
    const testFile = createTestFile(`# Changelog

##v1.0.0

- Missing space after ##

## v0.9.0(2025-01-01)

- Missing space before date

##    v0.8.0

- Extra spaces
`);
    const entries = parseChangelog(testFile);
    assert.deepStrictEqual(entries, [
      { version: 'unreleased', content: '##v1.0.0\n\n- Missing space after ##' },
      { version: '0.9.0', date: '2025-01-01', content: '- Missing space before date' },
      { version: '0.8.0', date: undefined, content: '- Extra spaces' }
    ]);
  });

  test('parses two-segment versions (e.g., 0.11)', () => {
    const testFile = createTestFile(`# 0.11
- Support for OCaml 5.4
- Fix windows

# 0.10
- compatibility with OCaml 5.3

# 0.9
- initial version
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 3);
    assert.strictEqual(entries[0].version, '0.11');
    assert.strictEqual(entries[1].version, '0.10');
    assert.strictEqual(entries[2].version, '0.9');
    assert.ok(entries[0].content.includes('Support for OCaml 5.4'));
  });

  test('parses single hash version headers', () => {
    const testFile = createTestFile(`# 1.0.0
- First stable release

## 0.9.0
- Beta release

### 0.8.0
- Alpha release
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 3);
    assert.strictEqual(entries[0].version, '1.0.0');
    assert.strictEqual(entries[1].version, '0.9.0');
    assert.strictEqual(entries[2].version, '0.8.0');
  });

  test('captures unreleased content before first version (no explicit header)', () => {
    const testFile = createTestFile(`Some intro text

- Unreleased feature 1
- Unreleased feature 2

# 0.11
- Released feature
`);
    const entries = parseChangelog(testFile);
    const unreleased = entries.find(e => e.version === 'unreleased');
    assert.ok(unreleased);
    assert.ok(unreleased.content.includes('Unreleased feature 1'));
    const version = entries.find(e => e.version === '0.11');
    assert.ok(version);
    assert.ok(version.content.includes('Released feature'));
  });

  test('parses single-number versions', () => {
    const testFile = createTestFile(`# v2
- Version 2 changes

# 1
- Version 1 changes
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].version, '2');
    assert.strictEqual(entries[1].version, '1');
  });

  test('parses date-based versions', () => {
    const testFile = createTestFile(`# 20240101
- New year release

# 20231225
- Christmas release
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].version, '20240101');
    assert.strictEqual(entries[1].version, '20231225');
  });

  test('handles very large changelog', () => {
    let content = '# Changelog\n\n';
    for (let i = 100; i >= 1; i--) {
      content += `## v${i}.0.0 (2025-01-01)\n\n`;
      for (let j = 0; j < 10; j++) {
        content += `- Feature ${i}-${j} with some description text\n`;
      }
      content += '\n';
    }
    const testFile = createTestFile(content);
    const entries = parseChangelog(testFile);

    assert.strictEqual(entries.length, 100);
    assert.strictEqual(entries[0].version, '100.0.0');
    assert.strictEqual(entries[99].version, '1.0.0');
  });
});

describe('validateChangelog', () => {
  afterEach(cleanupTestFiles);

  test('validates changelog with matching version', () => {
    const testFile = createTestFile(`## 1.0.0

- Added feature A
- Fixed bug B
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
    assert.strictEqual(validation.hasUnreleased, false);
    assert.strictEqual(validation.errors.length, 0);
    assert.ok(validation.versionContent?.includes('Added feature A'));
  });

  test('validates changelog with v prefix in version', () => {
    const testFile = createTestFile(`## v1.0.0

- Added feature A
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('validates when input has v prefix but changelog doesnt', () => {
    const testFile = createTestFile(`## 1.0.0

- Feature
`);
    const validation = validateChangelog(testFile, 'v1.0.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('warns about unreleased content', () => {
    const testFile = createTestFile(`## Unreleased

- Work in progress

## 1.0.0

- Released feature
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasUnreleased, true);
    assert.ok(validation.warnings.length > 0);
    assert.ok(validation.warnings[0].includes('Unreleased'));
  });

  test('fails when version not found', () => {
    const testFile = createTestFile(`## 0.9.0

- Old version
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, false);
    assert.strictEqual(validation.hasVersionEntry, false);
    assert.ok(validation.errors.length > 0);
    assert.ok(validation.errors[0].includes('does not contain an entry'));
  });

  test('fails when version entry is empty', () => {
    const testFile = createTestFile(`## 1.0.0

## 0.9.0

- Old version
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, false);
    assert.ok(validation.errors.some(e => e.includes('is empty')));
  });

  test('warns when version entry is too short', () => {
    const testFile = createTestFile(`## 1.0.0

- Fix
`);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.strictEqual(validation.valid, true);
    assert.ok(validation.warnings.some(w => w.includes('seems very short')));
  });

  test('fails when file does not exist', () => {
    const validation = validateChangelog('/nonexistent/path/to/file.md', '1.0.0');

    assert.strictEqual(validation.valid, false);
    assert.ok(validation.errors[0].includes('not found'));
  });

  test('validates pre-release versions', () => {
    const testFile = createTestFile(`## 1.0.0-beta.1

- Beta feature
`);
    const validation = validateChangelog(testFile, '1.0.0-beta.1');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('handles version with date correctly', () => {
    const testFile = createTestFile(`## v2.0.0 (2025-06-15)

- Major update with lots of changes
- Another change here
`);
    const validation = validateChangelog(testFile, '2.0.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('matches two-segment version in changelog with three-segment tag', () => {
    const testFile = createTestFile(`# 0.11
- Support for OCaml 5.4
`);
    const validation = validateChangelog(testFile, 'v0.11.0');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('matches three-segment version in changelog with two-segment tag', () => {
    const testFile = createTestFile(`## 0.11.0
- Support for OCaml 5.4
`);
    const validation = validateChangelog(testFile, '0.11');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
  });

  test('validates single hash version headers', () => {
    const testFile = createTestFile(`# 0.11
- Feature A
- Feature B
`);
    const validation = validateChangelog(testFile, '0.11');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasVersionEntry, true);
    assert.ok(validation.versionContent?.includes('Feature A'));
  });

  test('treats content before first version as unreleased', () => {
    const testFile = createTestFile(`Some notes here

- Pending change

# 0.11
- Released feature
`);
    const validation = validateChangelog(testFile, '0.11');

    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.hasUnreleased, true);
  });
});

describe('formatVersionChangelog', () => {
  afterEach(cleanupTestFiles);

  function format(content: string, version: string): string {
    const validation = validateChangelog(createTestFile(content), version);
    assert.ok(validation.entry, `no entry for ${version}: ${validation.errors.join('; ')}`);
    return formatVersionChangelog(validation.entry, version);
  }

  test('formats a version with its date and content', () => {
    const out = format(`## 1.0.0 (2025-01-13)

- Added feature A
- Fixed bug B

## 0.9.0

- Old version
`, '1.0.0');

    assert.strictEqual(out, '## 1.0.0 (2025-01-13)\n\n- Added feature A\n- Fixed bug B\n');
  });

  test('formats a version without a date', () => {
    assert.strictEqual(format('## v1.0.0\n\n- Feature A\n', 'v1.0.0'), '## v1.0.0\n\n- Feature A\n');
  });

  test('formats a pre-release version', () => {
    const out = format(`## v2.0.0-beta.1 (2025-03-01)

- Beta feature
- Another beta thing

## v1.0.0

- Stable release
`, '2.0.0-beta.1');

    assert.ok(out.includes('Beta feature'));
    assert.ok(!out.includes('Stable release'));
  });

  test('formats a version from the middle of the changelog', () => {
    const out = format(`## v3.0.0

- Latest

## v2.0.0 (2025-02-01)

- Middle version feature
- Another middle change

## v1.0.0

- First release
`, '2.0.0');

    assert.ok(out.includes('Middle version feature'));
    assert.ok(!out.includes('Latest'));
    assert.ok(!out.includes('First release'));
  });

  test('tag 1.0 matches heading 1.0.0 and formats under the tag', () => {
    const out = format('## 1.0.0 (2025-01-13)\n\n- Added feature A which is described at length\n', '1.0');

    assert.strictEqual(out, '## 1.0 (2025-01-13)\n\n- Added feature A which is described at length\n');
  });

  test('has no entry for a missing version', () => {
    const validation = validateChangelog(createTestFile('## 1.0.0\n\n- Feature A\n'), '2.0.0');

    assert.strictEqual(validation.valid, false);
    assert.strictEqual(validation.entry, undefined);
  });
});

describe('Edge Cases and Error Handling', () => {
  afterEach(cleanupTestFiles);

  test('handles file with Windows line endings (CRLF)', () => {
    const content = '# Changelog\r\n\r\n## Unreleased\r\n\r\n- Feature\r\n\r\n## v1.0.0\r\n\r\n- Old\r\n';
    const testFile = createTestFile(content);

    const entries = parseChangelog(testFile);
    assert.deepStrictEqual(entries.map(e => e.version), ['unreleased', '1.0.0']);
  });

  test('handles file with mixed line endings', () => {
    const content = '# Changelog\n\r\n## Unreleased\r\n\n- Feature\n';
    const testFile = createTestFile(content);

    const entries = parseChangelog(testFile);
    assert.deepStrictEqual(entries, []);
  });

  test('handles deeply nested markdown', () => {
    const testFile = createTestFile(`## v1.0.0

- Feature with nested content:
  - Sub-item 1
    - Sub-sub-item
  - Sub-item 2
- Another feature
  \`\`\`
  code block
  \`\`\`
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 1);
    assert.ok(entries[0].content.includes('Sub-item 1'));
  });

  test('handles version-like text in content without confusion', () => {
    const testFile = createTestFile(`## v1.0.0

- Updated to support Node v16.0.0 and higher
- Now compatible with React v18.0.0
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].version, '1.0.0');
  });

  test('handles changelog with only unreleased section', () => {
    const testFile = createTestFile(`# Changelog

## Unreleased

- Work in progress
`);
    const validation = validateChangelog(testFile, '1.0.0');
    assert.strictEqual(validation.valid, false);
    assert.strictEqual(validation.hasVersionEntry, false);
  });

  test('recovers from malformed changelog gracefully', () => {
    const testFile = createTestFile(`This is not a proper changelog
Just some random text
## Not really a version header because there's no version number

Some content here
`);
    const entries = parseChangelog(testFile);
    const validation = validateChangelog(testFile, '1.0.0');

    assert.deepStrictEqual(entries, []);
    assert.strictEqual(validation.valid, false);
  });

  test('handles extremely long version numbers', () => {
    const testFile = createTestFile(`## v999999999.999999999.999999999

- Big version
`);
    const entries = parseChangelog(testFile);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].version, '999999999.999999999.999999999');
  });
});
