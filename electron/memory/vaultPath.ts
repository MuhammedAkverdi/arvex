import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { app } from 'electron';
import { ARVEX_CONFIG } from '../../shared/arvexConfig';
import type { MemoryType } from '../../shared/memoryTypes';

export const VAULT_DIRECTORIES = [
  '00 System',
  '10 Profile',
  '20 People',
  '30 Projects',
  '40 Decisions',
  '50 Tasks',
  '60 Preferences',
  '70 Daily',
  '80 Knowledge',
  '90 Archive',
] as const;

export type VaultCategoryDirectory = (typeof VAULT_DIRECTORIES)[number];

export function resolveVaultPath(customPath?: string): string {
  const envPath = customPath || process.env.ARVEX_VAULT_PATH;
  if (envPath && envPath.trim()) {
    return path.resolve(envPath.trim());
  }

  let documentsDir: string;
  try {
    documentsDir = app.getPath('documents');
  } catch {
    documentsDir = path.join(os.homedir(), 'Documents');
  }

  return path.join(documentsDir, ARVEX_CONFIG.defaultVaultName);
}

export function getCategoryFolder(type: MemoryType): VaultCategoryDirectory {
  switch (type) {
    case 'profile':
      return '10 Profile';
    case 'person':
      return '20 People';
    case 'project':
      return '30 Projects';
    case 'decision':
      return '40 Decisions';
    case 'task':
      return '50 Tasks';
    case 'preference':
      return '60 Preferences';
    case 'episodic':
      return '70 Daily';
    default:
      return '40 Decisions';
  }
}

/** Prevent every M4 file operation from escaping the canonical vault root. */
export function isPathInsideVault(vaultPath: string, targetPath: string): boolean {
  const root = path.resolve(vaultPath);
  const target = path.resolve(targetPath);
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function resolveVaultRelativePath(vaultPath: string, relativePath: string): string {
  const target = path.resolve(vaultPath, relativePath);
  if (!isPathInsideVault(vaultPath, target)) {
    throw new Error('Vault path escapes the canonical vault root.');
  }
  return target;
}

const DEFAULT_ABOUT_MARKDOWN = `# About ARVEX Memory Vault

This folder is the canonical long-term memory store of your **ARVEX Personal AI Companion**.

## How It Works
- All memories are stored as standard Markdown files with YAML frontmatter.
- You can open this entire directory as an **Obsidian Vault** to browse, search, or edit your memories.
- ARVEX automatically scans this directory on startup and tolerates manual user edits.

## Folder Organization
- **00 System/**: System metadata, index, and guides.
- **10 Profile/**: Long-term facts about the user.
- **20 People/**: Facts about people and contacts.
- **30 Projects/**: Ongoing and past project information and states.
- **40 Decisions/**: Key decisions and architectural choices.
- **50 Tasks/**: Action items and reminders.
- **60 Preferences/**: Behavioral and personal preferences.
- **70 Daily/**: Daily episodic summaries.
- **80 Knowledge/**: Derived, rebuildable project/topic knowledge and connections. This is not canonical source memory.
- **90 Archive/**: Superseded or retired memories.

## Privacy Guarantee
Your memories remain 100% local on this machine. ARVEX never uploads your vault to cloud storage.
`;

export async function ensureVaultStructure(vaultPath: string): Promise<void> {
  await fs.mkdir(vaultPath, { recursive: true });

  for (const dirName of VAULT_DIRECTORIES) {
    const dirPath = path.join(vaultPath, dirName);
    await fs.mkdir(dirPath, { recursive: true });
  }

  const aboutPath = path.join(vaultPath, '00 System', 'About ARVEX Memory.md');
  try {
    await fs.access(aboutPath);
  } catch {
    await fs.writeFile(aboutPath, DEFAULT_ABOUT_MARKDOWN, 'utf-8');
  }
}
