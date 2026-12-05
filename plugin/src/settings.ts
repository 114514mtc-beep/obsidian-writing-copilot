import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type WritingCopilotPlugin from "./main";
import { validateLoopbackUrl } from "./textUtils";
import { CompleteEngineSpec } from "./types";

export class WritingCopilotSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: WritingCopilotPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Multi-Agent Writing Copilot 设置" });

    new Setting(containerEl)
      .setName("本地网关地址")
      .setDesc("仅允许本机回环地址（http://127.0.0.1:18765 或 http://localhost:18765）")
      .addText((text) => {
        let draftUrl = this.plugin.settings.bridgeUrl;
        text
          .setPlaceholder("http://127.0.0.1:18765")
          .setValue(this.plugin.settings.bridgeUrl)
          .onChange(async (value) => {
            draftUrl = value.trim() || "http://127.0.0.1:18765";
            const check = validateLoopbackUrl(draftUrl);
            if (check.valid && check.normalized) {
              this.plugin.settings.bridgeUrl = check.normalized;
              this.plugin.bridge.setBaseUrl(check.normalized);
              await this.plugin.saveSettings();
            }
          });
        text.inputEl.addEventListener("blur", () => {
          const check = validateLoopbackUrl(draftUrl);
          if (!check.valid || !check.normalized) {
            new Notice(check.error || "仅支持本机回环 http:// 地址");
            text.setValue(this.plugin.settings.bridgeUrl);
          }
        });
      })
      .addButton((btn) =>
        btn.setButtonText("测试连接").onClick(async () => {
          try {
            const h = await this.plugin.bridge.health();
            const summary = Object.entries(h.engines)
              .map(([k, v]) => `${k}:${v.available ? "OK" : "缺失"}`)
              .join(" | ");
            if (!this.plugin.settings.bridgeToken) {
              new Notice(`网关在线 (${summary})，但尚未填写本地令牌 (bridgeToken)`);
              return;
            }
            try {
              await this.plugin.bridge.verifyAuth();
              new Notice(`连接与 HMAC 令牌校验成功 (${summary})`);
            } catch (authErr) {
              new Notice(
                `网关在线但令牌校验失败：${(authErr as Error)?.message || authErr}`
              );
            }
          } catch {
            new Notice("连接失败，请先启动 bridge/server.mjs");
          }
        })
      );

    new Setting(containerEl)
      .setName("本地网关令牌 (X-OWC-Token)")
      .setDesc("对应 bridge/.bridge-token；使用 install-to-vault.ps1 安装会自动同步，也可手动粘贴")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("粘贴 bridge/.bridge-token 内容")
          .setValue(this.plugin.settings.bridgeToken)
          .onChange(async (value) => {
            this.plugin.settings.bridgeToken = value.trim();
            this.plugin.bridge.setToken(this.plugin.settings.bridgeToken);
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("L1 默认续写引擎 (Tab 幽灵字)")
      .setDesc("DSH 擅长中文文笔续写，Antigravity 擅长长上下文，Multi 会同时生成两路候选并用 Alt+] 切换")
      .addDropdown((dd) =>
        dd
          .addOption("dsh", "DSH (DeepSeek Flash 低思考快档)")
          .addOption("antigravity", "Antigravity (Gemini)")
          .addOption("codex", "Codex (GPT)")
          .addOption("multi", "Multi (DSH + Antigravity 双候选)")
          .setValue(this.plugin.settings.defaultEngine)
          .onChange(async (val) => {
            this.plugin.settings.defaultEngine = val as CompleteEngineSpec;
            await this.plugin.saveSettings();
            this.plugin.setStatusText();
          })
      );

    new Setting(containerEl)
      .setName("自动停顿触发续写")
      .setDesc("打字停顿后自动弹出灰色幽灵字；关闭后仅通过 Alt+\\ 或命令面板手动触发")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoTrigger)
          .onChange(async (value) => {
            this.plugin.settings.autoTrigger = value;
            if (!value) {
              this.plugin.cancelPendingCompletions();
            }
            await this.plugin.saveSettings();
            this.plugin.setStatusText();
          })
      );

    new Setting(containerEl)
      .setName("句末标点后台预取 (Speculative Prefetch)")
      .setDesc("在自动续写开启时，输入句号/问号/叹号或换行后后台预生成下一段")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.prefetchOnSentenceEnd)
          .onChange(async (value) => {
            this.plugin.settings.prefetchOnSentenceEnd = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("停顿触发延迟 (ms)")
      .setDesc("建议 350–700ms，过短可能打断中文输入节奏")
      .addSlider((slider) =>
        slider
          .setLimits(200, 1500, 50)
          .setValue(this.plugin.settings.debounceMs)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.debounceMs = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("单次续写最大字数")
      .addSlider((slider) =>
        slider
          .setLimits(80, 500, 20)
          .setValue(this.plugin.settings.maxChars)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxChars = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("注入 [[双链笔记]] 设定上下文")
      .setDesc("自动读取当前笔记引用的角色卡、世界观、参考资料（跳过标记 ai: off 的笔记）")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeLinkedNotes)
          .onChange(async (value) => {
            this.plugin.settings.includeLinkedNotes = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("最多注入关联双链笔记数")
      .addSlider((slider) =>
        slider
          .setLimits(0, 6, 1)
          .setValue(this.plugin.settings.maxLinkedNotes)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxLinkedNotes = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("读取 Vault 根目录 .writing/ 规则")
      .setDesc("自动加载 .writing/style.md、outline.md、glossary.md")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.includeWritingFolder)
          .onChange(async (value) => {
            this.plugin.settings.includeWritingFolder = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("显示行内引擎小徽标")
      .setDesc("在幽灵字末尾显示 [DSH · Tab] 提示")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showInlineBadge)
          .onChange(async (value) => {
            this.plugin.settings.showInlineBadge = value;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "模型配置" });

    new Setting(containerEl)
      .setName("Antigravity 续写模型 / 审校模型")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.antigravityModel)
          .onChange(async (v) => {
            this.plugin.settings.antigravityModel = v.trim() || "gemini-4-hydrogen-low";
            await this.plugin.saveSettings();
          })
      )
      .addText((t) =>
        t
          .setValue(this.plugin.settings.antigravityQualityModel)
          .onChange(async (v) => {
            this.plugin.settings.antigravityQualityModel = v.trim() || "gemini-4-hydrogen-medium";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Codex 续写模型 / 审校模型")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.codexModel)
          .onChange(async (v) => {
            this.plugin.settings.codexModel = v.trim() || "gpt-6.2-sol";
            await this.plugin.saveSettings();
          })
      )
      .addText((t) =>
        t
          .setValue(this.plugin.settings.codexQualityModel)
          .onChange(async (v) => {
            this.plugin.settings.codexQualityModel = v.trim() || "gpt-6.2-astra";
            await this.plugin.saveSettings();
          })
      );
  }
}
