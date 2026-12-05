import { EditorView } from "@codemirror/view";
import { Editor, MarkdownView, Menu, Notice, Plugin, parseYaml } from "obsidian";
import { BridgeClient } from "./bridgeClient";
import { createCompletionExtension } from "./completionController";
import {
  isAiDisabledForFile,
  isAiDisabledFromRawText,
} from "./contextCollector";
import {
  createGhostKeymap,
  ghostDecorationExtension,
  ghostStateField,
} from "./ghostText";
import { ReviewModal } from "./reviewModal";
import { RewriteModal } from "./rewriteModal";
import { WritingCopilotSettingTab } from "./settings";
import { validateLoopbackUrl } from "./textUtils";
import {
  CompleteEngineSpec,
  DEFAULT_SETTINGS,
  WritingCopilotSettings,
} from "./types";

const MAX_REVIEW_CHARS = 16000;

export default class WritingCopilotPlugin extends Plugin {
  settings!: WritingCopilotSettings;
  bridge!: BridgeClient;
  private statusBarItem!: HTMLElement;
  private triggerManualFn!: (view: EditorView) => void;
  private cancelAllViewsFn!: () => void;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.bridge = new BridgeClient(
      this.settings.bridgeUrl,
      this.settings.bridgeToken
    );

    const controller = createCompletionExtension(this);
    this.triggerManualFn = controller.triggerManual;
    this.cancelAllViewsFn = controller.cancelAllViews;

    this.registerEditorExtension([
      ghostStateField,
      ghostDecorationExtension,
      createGhostKeymap(this.triggerManualFn),
      ...controller.extensions,
    ]);

    this.addRibbonIcon("sparkles", "Multi-Agent Writing Copilot", (evt) => {
      this.openQuickActionMenu(evt);
    });

    this.statusBarItem = this.addStatusBarItem();
    this.statusBarItem.addClass("owc-status-item");
    this.setStatusText();
    this.statusBarItem.addEventListener("click", (evt) => {
      this.openStatusMenu(evt);
    });

    this.addCommand({
      id: "trigger-completion",
      name: "触发段落续写 (Ghost Text)",
      editorCallback: (_editor: Editor, view: MarkdownView) => {
        this.runTriggerCompletion(view);
      },
    });

    this.addCommand({
      id: "rewrite-selection",
      name: "改写选中文本 (L2 Diff 对比)",
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.runRewriteSelection(editor, view);
      },
    });

    this.addCommand({
      id: "multi-agent-review",
      name: "多智能体交叉审校 (DSH + Codex + Antigravity)",
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.runMultiAgentReview(editor, view);
      },
    });

    this.addCommand({
      id: "switch-engine",
      name: "切换默认续写引擎 (DSH / Antigravity / Codex / Multi)",
      callback: async () => {
        const order: CompleteEngineSpec[] = [
          "dsh",
          "antigravity",
          "codex",
          "multi",
        ];
        const idx = order.indexOf(this.settings.defaultEngine);
        const next = order[(idx + 1) % order.length];
        this.settings.defaultEngine = next;
        await this.saveSettings();
        this.setStatusText();
        new Notice(`默认续写引擎已切换为：${next.toUpperCase()}`);
      },
    });

    this.addCommand({
      id: "toggle-auto-complete",
      name: "开启/关闭自动停顿续写",
      callback: async () => {
        this.settings.autoTrigger = !this.settings.autoTrigger;
        if (!this.settings.autoTrigger) {
          this.cancelPendingCompletions();
        }
        await this.saveSettings();
        this.setStatusText();
        new Notice(
          `自动停顿续写已${this.settings.autoTrigger ? "开启" : "关闭"}`
        );
      },
    });

    this.addSettingTab(new WritingCopilotSettingTab(this.app, this));
  }

  private checkAiAllowed(editor: Editor, view: MarkdownView): boolean {
    if (
      isAiDisabledFromRawText(editor.getValue(), parseYaml) ||
      isAiDisabledForFile(this.app, view.file)
    ) {
      new Notice("当前笔记已设置 ai: off，已禁止发送内容至 AI。");
      return false;
    }
    return true;
  }

  private runTriggerCompletion(view: MarkdownView): void {
    // @ts-expect-error Obsidian exposes CodeMirror 6 EditorView on editor.cm
    const cmView = view.editor?.cm as EditorView | undefined;
    if (cmView) {
      this.triggerManualFn(cmView);
    }
  }

  private runRewriteSelection(editor: Editor, view: MarkdownView): void {
    if (!this.checkAiAllowed(editor, view)) return;
    if (editor.listSelections().length > 1) {
      new Notice("暂不支持多光标同时改写，请仅保留单个选区。");
      return;
    }
    const selection = editor.getSelection();
    if (!selection || !selection.trim()) {
      new Notice("请先选中一段要改写的文字。");
      return;
    }
    const fromOffset = editor.posToOffset(editor.getCursor("from"));
    const toOffset = editor.posToOffset(editor.getCursor("to"));
    new RewriteModal(
      this.app,
      this,
      editor,
      view,
      selection,
      fromOffset,
      toOffset
    ).open();
  }

  private runMultiAgentReview(editor: Editor, view: MarkdownView): void {
    if (!this.checkAiAllowed(editor, view)) return;
    const selection = editor.getSelection();
    const hasSelection = Boolean(selection && selection.trim());
    const raw = hasSelection ? selection : editor.getValue();
    if (!raw.trim()) {
      new Notice("当前笔记内容为空，无法审校。");
      return;
    }
    if (hasSelection && raw.length > MAX_REVIEW_CHARS) {
      new Notice(
        `选中片段（${raw.length} 字）超过 ${MAX_REVIEW_CHARS} 字上限，请缩小选区后重试。`
      );
      return;
    }
    const targetText =
      raw.length > MAX_REVIEW_CHARS ? raw.slice(0, MAX_REVIEW_CHARS) : raw;
    const scopeLabel = hasSelection
      ? "选中片段"
      : raw.length > MAX_REVIEW_CHARS
        ? `全文前 ${MAX_REVIEW_CHARS} 字`
        : "当前正文";
    new ReviewModal(
      this.app,
      this,
      editor,
      view,
      targetText,
      scopeLabel
    ).open();
  }

  cancelPendingCompletions(): void {
    this.cancelAllViewsFn?.();
  }

  setStatusText(detail?: string): void {
    if (!this.statusBarItem) return;
    const engineLabel = this.settings.defaultEngine.toUpperCase();
    const autoLabel = this.settings.autoTrigger ? "" : " (手动)";
    const suffix = detail ? ` · ${detail}` : "";
    this.statusBarItem.setText(`✦ Copilot: ${engineLabel}${autoLabel}${suffix}`);
  }

  private openQuickActionMenu(evt: MouseEvent): void {
    const menu = new Menu();
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const ensureEditingView = (): MarkdownView | null => {
      if (!activeView) {
        new Notice("请先打开一篇 Markdown 笔记。");
        return null;
      }
      if (activeView.getMode() !== "source") {
        new Notice("请先切换到编辑/实时预览模式再使用续写或改写。");
        return null;
      }
      return activeView;
    };

    menu.addItem((item) =>
      item.setTitle("✨ 触发段落续写 (Alt+\\)").onClick(() => {
        const v = ensureEditingView();
        if (v) this.runTriggerCompletion(v);
      })
    );

    menu.addItem((item) =>
      item.setTitle("✏️ 改写选中文本 (L2 Diff)").onClick(() => {
        const v = ensureEditingView();
        if (v) this.runRewriteSelection(v.editor, v);
      })
    );

    menu.addItem((item) =>
      item.setTitle("🔍 多智能体交叉审校 (L3)").onClick(() => {
        if (!activeView) {
          new Notice("请先打开一篇 Markdown 笔记。");
          return;
        }
        this.runMultiAgentReview(activeView.editor, activeView);
      })
    );

    menu.addSeparator();
    this.appendEngineMenuItems(menu);
    menu.showAtMouseEvent(evt);
  }

  private openStatusMenu(evt: MouseEvent): void {
    const menu = new Menu();
    this.appendEngineMenuItems(menu);
    menu.showAtMouseEvent(evt);
  }

  private appendEngineMenuItems(menu: Menu): void {
    const engines: { id: CompleteEngineSpec; label: string }[] = [
      { id: "dsh", label: "L1 引擎：DSH (DeepSeek 中文续写)" },
      { id: "antigravity", label: "L1 引擎：Antigravity (Gemini)" },
      { id: "codex", label: "L1 引擎：Codex (GPT)" },
      { id: "multi", label: "L1 引擎：Multi (DSH + Antigravity 双路)" },
    ];

    for (const eng of engines) {
      menu.addItem((item) =>
        item
          .setTitle(eng.label)
          .setChecked(this.settings.defaultEngine === eng.id)
          .onClick(async () => {
            this.settings.defaultEngine = eng.id;
            await this.saveSettings();
            this.setStatusText();
          })
      );
    }

    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(
          this.settings.autoTrigger ? "暂停自动停顿续写" : "开启自动停顿续写"
        )
        .onClick(async () => {
          this.settings.autoTrigger = !this.settings.autoTrigger;
          if (!this.settings.autoTrigger) {
            this.cancelPendingCompletions();
          }
          await this.saveSettings();
          this.setStatusText();
        })
    );
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    const urlCheck = validateLoopbackUrl(this.settings.bridgeUrl);
    this.settings.bridgeUrl =
      urlCheck.valid && urlCheck.normalized
        ? urlCheck.normalized
        : DEFAULT_SETTINGS.bridgeUrl;
    this.settings.bridgeToken = String(this.settings.bridgeToken || "").trim();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
