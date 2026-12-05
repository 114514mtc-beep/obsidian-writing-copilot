import { App, Editor, MarkdownView, Modal, Notice, parseYaml } from "obsidian";
import {
  buildContextForDoc,
  isAiDisabledForFile,
  isAiDisabledFromRawText,
} from "./contextCollector";
import type WritingCopilotPlugin from "./main";
import { EngineId, ReviewResultItem } from "./types";

const MAX_REVIEW_CHARS = 16000;

export class ReviewModal extends Modal {
  private enabledEngines = new Set<EngineId>(["dsh", "codex", "antigravity"]);
  private focus = "";
  private results: ReviewResultItem[] = [];
  private abortController: AbortController | null = null;
  private runSeq = 0;
  private closed = false;
  private readonly initialFilePath: string;

  private statusEl!: HTMLElement;
  private resultsEl!: HTMLElement;
  private insertBtn!: HTMLButtonElement;
  private copyBtn!: HTMLButtonElement;

  constructor(
    app: App,
    private plugin: WritingCopilotPlugin,
    private editor: Editor,
    private mdView: MarkdownView,
    private targetText: string,
    private scopeLabel: string
  ) {
    super(app);
    this.initialFilePath = mdView.file?.path ?? "";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("owc-modal");

    contentEl.createEl("h3", {
      text: `L3 多智能体交叉审校（${this.scopeLabel} · ${this.targetText.length} 字）`,
    });

    const enginesRow = contentEl.createDiv({ cls: "owc-preset-row" });
    const engineDefs: { id: EngineId; label: string }[] = [
      { id: "dsh", label: "DSH：文笔与节奏" },
      { id: "codex", label: "Codex：逻辑与漏洞" },
      { id: "antigravity", label: "Antigravity：设定一致性" },
    ];
    for (const def of engineDefs) {
      const labelEl = enginesRow.createEl("label", { cls: "owc-checkbox-chip" });
      const cb = labelEl.createEl("input", { type: "checkbox" });
      cb.checked = this.enabledEngines.has(def.id);
      cb.addEventListener("change", () => {
        if (cb.checked) this.enabledEngines.add(def.id);
        else this.enabledEngines.delete(def.id);
      });
      labelEl.createSpan({ text: def.label });
    }

    const focusRow = contentEl.createDiv({ cls: "owc-control-row" });
    const focusInput = focusRow.createEl("input", {
      type: "text",
      cls: "owc-input",
      placeholder: "可选：指定本次审校重点（如：检查时间线和配角称呼是否一致）",
    });
    focusInput.addEventListener("input", () => {
      this.focus = focusInput.value;
    });

    const runBtn = focusRow.createEl("button", {
      text: "开始并行审校",
      cls: "mod-cta",
    });
    runBtn.addEventListener("click", () => {
      void this.runReview();
    });

    this.statusEl = contentEl.createDiv({
      text: "将并行调度所选模型对文本进行独立审查",
      cls: "owc-muted",
    });
    this.resultsEl = contentEl.createDiv({ cls: "owc-review-results" });

    const footer = contentEl.createDiv({ cls: "owc-footer" });
    const closeBtn = footer.createEl("button", { text: "关闭" });
    closeBtn.addEventListener("click", () => this.close());

    this.copyBtn = footer.createEl("button", { text: "复制全部意见" });
    this.copyBtn.disabled = true;
    this.copyBtn.addEventListener("click", async () => {
      const md = this.formatResultsAsMarkdown();
      try {
        await navigator.clipboard.writeText(md);
        new Notice("已复制全部审校意见到剪贴板");
      } catch {
        new Notice("无法写入系统剪贴板，请手动全选复制或点击“在文末插入审校批注”。");
      }
    });

    this.insertBtn = footer.createEl("button", {
      text: "在文末插入审校批注",
      cls: "mod-cta",
    });
    this.insertBtn.disabled = true;
    this.insertBtn.addEventListener("click", () => {
      if ((this.mdView.file?.path ?? "") !== this.initialFilePath) {
        new Notice("当前活动文档已切换，已取消插入批注以防写入错误笔记。");
        return;
      }
      const md = this.formatResultsAsMarkdown();
      const lastLine = this.editor.lastLine();
      const endPos = { line: lastLine, ch: this.editor.getLine(lastLine).length };
      this.editor.replaceRange(`\n\n${md}\n`, endPos);
      new Notice("已在当前笔记末尾插入审校 Callout");
      this.close();
    });
  }

  private async runReview(): Promise<void> {
    if (this.targetText.length > MAX_REVIEW_CHARS) {
      const msg = `审校文本（${this.targetText.length} 字）超过 ${MAX_REVIEW_CHARS} 字上限，请缩小选区后重试。`;
      this.statusEl.setText(msg);
      new Notice(msg);
      return;
    }

    const fullText = this.editor.getValue();
    if (
      isAiDisabledFromRawText(fullText, parseYaml) ||
      isAiDisabledForFile(this.app, this.mdView.file)
    ) {
      const msg = "当前笔记已设置 ai: off，已取消审校请求。";
      this.statusEl.setText(msg);
      new Notice(msg);
      return;
    }

    const engines = Array.from(this.enabledEngines);
    if (engines.length === 0) {
      new Notice("请至少选择一个审校引擎");
      return;
    }

    const mySeq = ++this.runSeq;
    const ctrl = new AbortController();
    this.abortController?.abort();
    this.abortController = ctrl;

    this.results = [];
    this.insertBtn.disabled = true;
    this.copyBtn.disabled = true;
    this.resultsEl.empty();
    this.statusEl.setText(`正在并行调用 ${engines.join(" + ")} 审校中，请稍候...`);

    try {
      const ctx = await buildContextForDoc(
        this.app,
        this.mdView.file,
        fullText,
        0,
        this.plugin.settings
      );

      if (this.closed || mySeq !== this.runSeq || ctrl.signal.aborted) return;

      const latestText = this.editor.getValue();
      if (
        isAiDisabledFromRawText(latestText, parseYaml) ||
        isAiDisabledForFile(this.app, this.mdView.file)
      ) {
        this.statusEl.setText("当前笔记已设置 ai: off，已取消发送。");
        return;
      }

      const res = await this.plugin.bridge.review(
        {
          engines,
          text: this.targetText,
          focus: this.focus,
          linkedContext: ctx.linkedContext,
          styleGuide: ctx.styleGuide,
          models: {
            antigravityQuality: this.plugin.settings.antigravityQualityModel,
            codexQuality: this.plugin.settings.codexQualityModel,
          },
        },
        ctrl.signal
      );

      if (this.closed || mySeq !== this.runSeq || ctrl.signal.aborted) return;

      this.results = res.results || [];
      this.renderResults();
      this.statusEl.setText("交叉审校完成");
      const anyOk = this.results.some((r) => r.ok && r.text);
      this.insertBtn.disabled = !anyOk;
      this.copyBtn.disabled = !anyOk;
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      if (this.closed || mySeq !== this.runSeq) return;
      this.statusEl.setText(`审校失败：${(err as Error)?.message || err}`);
    }
  }

  private renderResults(): void {
    this.resultsEl.empty();
    for (const item of this.results) {
      const card = this.resultsEl.createDiv({ cls: "owc-review-card" });
      const head = card.createDiv({ cls: "owc-review-card-head" });
      head.createSpan({
        text: `${item.engine.toUpperCase()} (${item.model || "default"})`,
        cls: "owc-review-title",
      });
      head.createSpan({
        text: item.ok ? `${item.latencyMs ?? 0}ms` : "失败",
        cls: "owc-muted",
      });
      const body = card.createDiv({ cls: "owc-review-card-body" });
      body.setText(item.ok ? item.text : item.error || "无输出");
    }
  }

  private formatResultsAsMarkdown(): string {
    const today = new Date().toISOString().slice(0, 10);
    const lines = [`> [!note]- 多智能体交叉审校意见 (${today})`];
    for (const item of this.results) {
      if (!item.ok || !item.text) continue;
      lines.push(`> ### ${item.engine.toUpperCase()} (${item.model})`);
      for (const l of item.text.split(/\r?\n/)) {
        lines.push(`> ${l}`);
      }
      lines.push(">");
    }
    return lines.join("\n");
  }

  onClose(): void {
    this.closed = true;
    this.runSeq += 1;
    this.abortController?.abort();
    this.contentEl.empty();
  }
}
