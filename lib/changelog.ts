import Fs from 'fs';

export interface ChangelogEntry {
  version: string;
  date?: string;
  content: string;
}

export interface ChangelogValidation {
  valid: boolean;
  hasUnreleased: boolean;
  hasVersionEntry: boolean;
  versionContent?: string;
  entry?: ChangelogEntry;
  warnings: string[];
  errors: string[];
}

const VERSION_PATTERN = /^#{1,3}\s+v?(\d+(?:\.\d+)*(?:-[a-zA-Z0-9.]+)?)\s*(?:\(([^)]+)\))?/;
const TITLE_PATTERN = /^#\s+(Changelog|Changes)\s*$/i;

export function parseChangelog(changelogPath: string): ChangelogEntry[] {
  try {
    const content = Fs.readFileSync(changelogPath, 'utf-8');
    const entries: ChangelogEntry[] = [];
    const lines = content.split('\n');

    let currentEntry: ChangelogEntry | null = null;
    let currentContent: string[] = [];
    let foundFirstVersion = false;
    let unreleasedContent: string[] = [];

    for (const line of lines) {
      const versionMatch = line.match(VERSION_PATTERN);

      if (versionMatch) {
        if (!foundFirstVersion && unreleasedContent.length > 0) {
          const trimmed = unreleasedContent.join('\n').trim();
          if (trimmed) {
            entries.push({ version: 'unreleased', content: trimmed });
          }
        }
        foundFirstVersion = true;

        if (currentEntry) {
          currentEntry.content = currentContent.join('\n').trim();
          entries.push(currentEntry);
        }

          currentEntry = {
            version: versionMatch[1],
            date: versionMatch[2],
            content: ''
          };
        currentContent = [];
      } else if (foundFirstVersion && currentEntry) {
        currentContent.push(line);
      } else if (!foundFirstVersion && !line.match(TITLE_PATTERN)) {
        unreleasedContent.push(line);
      }
    }

    if (currentEntry) {
      currentEntry.content = currentContent.join('\n').trim();
      entries.push(currentEntry);
    }

    return entries;
  } catch (error: any) {
    throw new Error(`Failed to parse changelog: ${error.message}`);
  }
}

function normalizeVersion(version: string): string {
  return version.replace(/^v/, '').replace(/(?:\.0)+$/, '');
}

function versionsMatch(a: string, b: string): boolean {
  return normalizeVersion(a) === normalizeVersion(b);
}

export function validateChangelog(
  changelogPath: string,
  expectedVersion: string
): ChangelogValidation {
  const validation: ChangelogValidation = {
    valid: true,
    hasUnreleased: false,
    hasVersionEntry: false,
    warnings: [],
    errors: []
  };

  try {
    if (!Fs.existsSync(changelogPath)) {
      validation.valid = false;
      validation.errors.push(`Changelog file not found: ${changelogPath}`);
      return validation;
    }

    const entries = parseChangelog(changelogPath);

    if (entries.length === 0) {
      validation.valid = false;
      validation.errors.push('Changelog is empty or could not be parsed');
      return validation;
    }

    const unreleasedEntry = entries.find(e => e.version === 'unreleased');
    if (unreleasedEntry && unreleasedEntry.content.trim().length > 0) {
      validation.hasUnreleased = true;
      validation.warnings.push(
        'Changelog has content in the Unreleased section. ' +
        'Consider moving it to the version section or removing it.'
      );
    }

    const versionEntry = entries.find(e =>
      e.version !== 'unreleased' && versionsMatch(e.version, expectedVersion)
    );

    if (!versionEntry) {
      validation.valid = false;
      validation.hasVersionEntry = false;
      validation.errors.push(
        `Changelog does not contain an entry for version ${expectedVersion}. ` +
        `Found versions: ${entries.filter(e => e.version !== 'unreleased').map(e => e.version).join(', ')}`
      );
      return validation;
    }

    validation.hasVersionEntry = true;
    validation.versionContent = versionEntry.content;
    validation.entry = versionEntry;

    if (!versionEntry.content || versionEntry.content.trim().length === 0) {
      validation.valid = false;
      validation.errors.push(`Changelog entry for ${expectedVersion} is empty`);
    }

    if (versionEntry.content.trim().length < 20) {
      validation.warnings.push(
        `Changelog entry for ${expectedVersion} seems very short. ` +
        `Make sure to document all changes.`
      );
    }

  } catch (error: any) {
    validation.valid = false;
    validation.errors.push(`Error validating changelog: ${error.message}`);
  }

  return validation;
}

export function formatVersionChangelog(entry: ChangelogEntry, version: string): string {
  return `## ${version}${entry.date ? ` (${entry.date})` : ''}\n\n${entry.content}\n`;
}
