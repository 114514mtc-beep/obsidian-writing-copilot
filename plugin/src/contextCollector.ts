import { App, TFile, parseYaml } from "obsidian";
import {
  isAiDisabledFromRawText,
  isAiOptOutValue,
  stripFrontmatter,
} from "./textUtils";
import { WritingCopilotSettings } from "./types";

export { isAiDisabledFromRawText, stripFrontmatter };

export interface EditorContextBundle {
  vaultNamespace: string;
  documentPath: string;
  prefix: string;
  suffix: string;
  headingPath: string[];
  linkedContext: string;
  styleGuide: string;
}

function hashOpaqueName(name: string): string {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `v_${(h >>> 0).toString(16)}`;
}

export function isAiDisabledForFile(app: App, file: TFile | null): boolean {
  if (!file) return true;
  const cache = app.metadataCache.getFileCache(file);
  if (!cache) return false;
  const fm = cache.frontmatter;
  if (!fm) return false;
  return isAiOptOutValue(fm.ai);
}

export function extractHeadingPath(textBeforeCursor: string): string[] {
  const stack: { level: number; title: string }[] = [];
  const lines = textBeforeCursor.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!m) continue;
    const level = m[1].length;
    const title = m[2].trim();
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    stack.push({ level, title });
  }
  return stack.map((h) => h.title);
}

export async function collectLinkedNotesContext(
  app: App,
  activeFile: TFile | null,
  maxNotes = 3,
  maxCharsPerNote = 700
): Promise<string> {
  if (!activeFile || maxNotes <= 0) return "";
  const cache = app.metadataCache.getFileCache(activeFile);
  const links = cache?.links ?? [];
  if (links.length === 0) return "";

  const seenPaths = new Set<string>();
  const blocks: string[] = [];

  for (const link of links) {
    if (blocks.length >= maxNotes) break;
    const target = app.metadataCache.getFirstLinkpathDest(
      link.link,
      activeFile.path
    );
    if (!target || target.path === activeFile.path) continue;
    if (seenPaths.has(target.path)) continue;
    seenPaths.add(target.path);

    if (isAiDisabledForFile(app, target)) continue;
    if (target.extension !== "md") continue;

    try {
      const raw = await app.vault.cachedRead(target);
      if (isAiDisabledFromRawText(raw, parseYaml)) continue;
      const body = stripFrontmatter(raw);
      if (!body) continue;
      const excerpt =
        body.length > maxCharsPerNote
          ? body.slice(0, maxCharsPerNote) + "\n..."
          : body;
      blocks.push(`[设定/关联笔记: ${target.basename}]\n${excerpt}`);
    } catch {
      // ignore unreadable linked file
    }
  }

  return blocks.join("\n\n");
}

export async function collectWritingFolderContext(app: App): Promise<string> {
  const files = [
    { label: "文风规范 (style.md)", path: ".writing/style.md", limit: 700 },
    { label: "大纲 (outline.md)", path: ".writing/outline.md", limit: 700 },
    { label: "术语与人物表 (glossary.md)", path: ".writing/glossary.md", limit: 500 },
  ];

  const sections: string[] = [];
  for (const item of files) {
    try {
      const exists = await app.vault.adapter.exists(item.path);
      if (!exists) continue;
      const raw = await app.vault.adapter.read(item.path);
      if (isAiDisabledFromRawText(raw, parseYaml)) continue;
      const clean = stripFrontmatter(raw);
      if (!clean) continue;
      const sliced =
        clean.length > item.limit ? clean.slice(0, item.limit) + "\n..." : clean;
      sections.push(`[${item.label}]\n${sliced}`);
    } catch {
      // ignore adapter error
    }
  }
  return sections.join("\n\n");
}

export async function buildContextForDoc(
  app: App,
  activeFile: TFile | null,
  fullText: string,
  cursorOffset: number,
  settings: WritingCopilotSettings
): Promise<EditorContextBundle> {
  const before = fullText.slice(0, cursorOffset);
  const prefix = before.slice(-1500);
  const suffix = fullText.slice(cursorOffset, cursorOffset + 500);
  const headingPath = extractHeadingPath(before);

  const [linkedContext, styleGuide] = await Promise.all([
    settings.includeLinkedNotes
      ? collectLinkedNotesContext(app, activeFile, settings.maxLinkedNotes, 700)
      : Promise.resolve(""),
    settings.includeWritingFolder
      ? collectWritingFolderContext(app)
      : Promise.resolve(""),
  ]);

  return {
    vaultNamespace: hashOpaqueName(app.vault.getName()),
    documentPath: activeFile?.path ?? "",
    prefix,
    suffix,
    headingPath,
    linkedContext,
    styleGuide,
  };
}
