import { App, Editor, MarkdownView, Modal, Notice, parseYaml } from "obsidian";
import {
  buildContextForDoc,
  isAiDisabledForFile,
  isAiDisabledFromRawText,
} from "./contextCollector";
import { computeDiff } from "./diff";
import type WritingCopilotPlugin from "./main";
import { EngineId } from "./types";

const MAX_REWRITE_CHARS = 12000;

const PRESET_INSTRUCTIONS = [
  "润色得更自然流畅",
  "增强画面感与细节描写",
  "精简 30%，去掉啰嗦修饰",
  "让人物对话更有张力和性格",
  "改写为严谨凝练的学术/报告风格",
];

export class RewriteModal extends Modal {
  private selectedEngine: EngineId;
  private instruction = PRESET_INSTRUCTIONS[0];
  private rewritten = "";
  private showDiff = true;
  private abortController: AbortController | null = null;
  private runSeq = 0;
  private closed = false;
  private readonly initialFilePath: string;

  private previewEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private applyBtn!: HTMLButtonElement;
  private insertBelowBtn!: HTMLButtonElement;

  constructor(
    app: App,
    private plugin: WritingCopilotPlugin,
    private editor: Editor,
    private mdView: MarkdownView,
    private selection: string,
    private fromOffset: number,
    private toOffset: number
  ) {
    super(app);
    const def = plugin.settings.defaultEngine;
    this.selectedEngine = def === "multi" ? "dsh" : def;
    this.initialFilePath = mdView.file?.path ?? "";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("owc-modal");

    contentEl.createEl("h3", { text: "L2 选区改写（多智能体 Diff）" });

    const controlRow = contentEl.createDiv({ cls: "owc-control-row" });

    const engineSelect = controlRow.createEl("select", { cls: "owc-select" });
    const engines: { id: EngineId; label: string }[] = [
      { id: "dsh", label: "DSH (DeepSeek 中文润色)" },
      { id: "antigravity", label: "Antigravity (Gemini 统筹)" },
      { id: "codex", label: "Codex (GPT 逻辑/英译)" },
    ];
    for (const eng of engines) {
      const opt = engineSelect.createEl("option", {
        value: eng.id,
        text: eng.label,
      });
      if (eng.id === this.selectedEngine) opt.selected = true;
    }
    engineSelect.addEventListener("change", () => {
      this.selectedEngine = engineSelect.value as EngineId;
    });

    const inputEl = controlRow.createEl("input", {
      type: "text",
      cls: "owc-input",
      placeholder: "输入改写要求（如：加强心理描写，保留原意）",
    });
    inputEl.value = this.instruction;
    inputEl.addEventListener("input", () => {
      this.instruction = inputEl.value;
    });
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void this.runRewrite();
      }
    });

    const runBtn = controlRow.createEl("button", {
      text: "生成改写",
      cls: "mod-cta",
    });
    runBtn.addEventListener("click", () => {
      void this.runRewrite();
    });

    const presetRow = contentEl.createDiv({ cls: "owc-preset-row" });
    for (const preset of PRESET_INSTRUCTIONS) {
      const chip = presetRow.createEl("button", {
        text: preset,
        cls: "owc-chip",
      });
      chip.addEventListener("click", () => {
        this.instruction = preset;
        inputEl.value = preset;
        void this.runRewrite();
      });
    }

    const bar = contentEl.createDiv({ cls: "owc-status-bar" });
    this.statusEl = bar.createSpan({
      text: "选择预设或输入指令后点击“生成改写”",
      cls: "owc-muted",
    });
    const toggleBtn = bar.createEl("button", {
      text: "切换纯文本/Diff",
      cls: "owc-link-btn",
    });
    toggleBtn.addEventListener("click", () => {
      this.showDiff = !this.showDiff;
      this.renderPreview();
    });

    this.previewEl = contentEl.createDiv({ cls: "owc-preview-box" });
    this.previewEl.setText(this.selection);

    const footer = contentEl.createDiv({ cls: "owc-footer" });
    const cancelBtn = footer.createEl("button", { text: "取消" });
    cancelBtn.addEventListener("click", () => this.close());

    this.insertBelowBtn = footer.createEl("button", { text: "插在原文下方" });
    this.insertBelowBtn.disabled = true;
    this.insertBelowBtn.addEventListener("click", () => {
      if (!this.rewritten || !this.verifyTargetRangeUnchanged()) return;
      const toPos = this.editor.offsetToPos(this.toOffset);
      this.editor.replaceRange(`\n\n${this.rewritten}`, toPos);
      this.close();
    });

    this.applyBtn = footer.createEl("button", {
      text: "替换原文",
      cls: "mod-cta",
    });
    this.applyBtn.disabled = true;
    this.applyBtn.addEventListener("click", () => {
      if (!this.rewritten || !this.verifyTargetRangeUnchanged()) return;
      const fromPos = this.editor.offsetToPos(this.fromOffset);
      const toPos = this.editor.offsetToPos(this.toOffset);
      this.editor.replaceRange(this.rewritten, fromPos, toPos);
      this.close();
    });
  }

  private verifyTargetRangeUnchanged(): boolean {
    if ((this.mdView.file?.path ?? "") !== this.initialFilePath) {
      new Notice("当前活动文档已切换，已取消替换以防误覆盖。");
      return false;
    }
    const fromPos = this.editor.offsetToPos(this.fromOffset);
    const toPos = this.editor.offsetToPos(this.toOffset);
    const currentSlice = this.editor.getRange(fromPos, toPos);
    if (currentSlice !== this.selection) {
      new Notice("原文内容已发生变化，已取消替换，请重新选中后再改写。");
      return false;
    }
    return true;
  }

  private async runRewrite(): Promise<void> {
    if (this.selection.length > MAX_REWRITE_CHARS) {
      const msg = `选中文本（${this.selection.length} 字）超过 ${MAX_REWRITE_CHARS} 字上限，请分段选中后再改写。`;
      this.statusEl.setText(msg);
      new Notice(msg);
      return;
    }

    const fullText = this.editor.getValue();
    if (
      isAiDisabledFromRawText(fullText, parseYaml) ||
      isAiDisabledForFile(this.app, this.mdView.file)
    ) {
      const msg = "当前笔记已设置 ai: off，已取消改写请求。";
      this.statusEl.setText(msg);
      new Notice(msg);
      return;
    }

    const mySeq = ++this.runSeq;
    const ctrl = new AbortController();
    this.abortController?.abort();
    this.abortController = ctrl;

    this.rewritten = "";
    this.renderPreview();
    this.applyBtn.disabled = true;
    this.insertBelowBtn.disabled = true;
    this.statusEl.setText(`正在调用 ${this.selectedEngine.toUpperCase()} 改写中...`);

    try {
      const ctx = await buildContextForDoc(
        this.app,
        this.mdView.file,
        fullText,
        this.fromOffset,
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

      const suffix = fullText.slice(this.toOffset, this.toOffset + 400);
      const res = await this.plugin.bridge.rewrite(
        {
          engine: this.selectedEngine,
          instruction: this.instruction || "润色得更自然流畅",
          selection: this.selection,
          prefix: ctx.prefix,
          suffix,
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

      if (!res.ok || !res.rewritten) {
        this.statusEl.setText(`失败：${res.error || "空输出"}`);
        return;
      }

      this.rewritten = res.rewritten;
      this.statusEl.setText(
        `已完成 (${res.engine} · ${res.model} · ${res.latencyMs ?? 0}ms)`
      );
      this.applyBtn.disabled = false;
      this.insertBelowBtn.disabled = false;
      this.renderPreview();
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      if (this.closed || mySeq !== this.runSeq) return;
      const msg = (err as Error)?.message || String(err);
      this.statusEl.setText(`请求出错：${msg}`);
      new Notice("无法连接本地写作网关，请确认 bridge/server.mjs 已运行且令牌有效");
    }
  }

  private renderPreview(): void {
    this.previewEl.empty();
    if (!this.rewritten) {
      this.previewEl.setText(this.selection);
      return;
    }

    if (!this.showDiff) {
      this.previewEl.setText(this.rewritten);
      return;
    }

    const segments = computeDiff(this.selection, this.rewritten);
    for (const seg of segments) {
      if (seg.op === "equal") {
        this.previewEl.createSpan({ text: seg.text });
      } else if (seg.op === "del") {
        this.previewEl.createSpan({ text: seg.text, cls: "owc-diff-del" });
      } else {
        this.previewEl.createSpan({ text: seg.text, cls: "owc-diff-ins" });
      }
    }
  }

  onClose(): void {
    this.closed = true;
    this.runSeq += 1;
    this.abortController?.abort();
    this.contentEl.empty();
  }
}
