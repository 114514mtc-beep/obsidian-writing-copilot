import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { MarkdownView, Notice, parseYaml } from "obsidian";
import {
  buildContextForDoc,
  isAiDisabledForFile,
  isAiDisabledFromRawText,
} from "./contextCollector";
import {
  clearGhostEffect,
  setGhostEffect,
  setGhostLoadingEffect,
} from "./ghostText";
import type WritingCopilotPlugin from "./main";

const SENTENCE_END_RE = /[。！？\n.!?]$/;

export function createCompletionExtension(plugin: WritingCopilotPlugin) {
  const activeViews = new Set<EditorView>();
  const controllers = new WeakMap<EditorView, AbortController>();
  const prefetchControllers = new WeakMap<EditorView, AbortController>();
  const timers = new WeakMap<EditorView, number>();
  const composingViews = new WeakSet<EditorView>();
  const compositionStartVersion = new WeakMap<EditorView, number>();
  const docVersions = new WeakMap<EditorView, number>();

  const getDocVersion = (view: EditorView): number =>
    docVersions.get(view) ?? 0;

  const bumpDocVersion = (view: EditorView): number => {
    const next = getDocVersion(view) + 1;
    docVersions.set(view, next);
    return next;
  };

  const hasAnyForegroundController = (): boolean => {
    for (const v of activeViews) {
      if (controllers.has(v)) return true;
    }
    return false;
  };

  const cancelForeground = (view: EditorView) => {
    const t = timers.get(view);
    if (t !== undefined) {
      window.clearTimeout(t);
      timers.delete(view);
    }
    const ctrl = controllers.get(view);
    if (ctrl) {
      ctrl.abort();
      controllers.delete(view);
      if (!hasAnyForegroundController()) {
        plugin.setStatusText();
      }
    }
  };

  const cancelPrefetch = (view: EditorView) => {
    const pCtrl = prefetchControllers.get(view);
    if (pCtrl) {
      pCtrl.abort();
      prefetchControllers.delete(view);
    }
  };

  const cancelAll = (view: EditorView) => {
    cancelForeground(view);
    cancelPrefetch(view);
  };

  const cancelAllViews = () => {
    for (const view of activeViews) {
      cancelAll(view);
      view.dispatch({ effects: clearGhostEffect.of(undefined) });
    }
    plugin.setStatusText();
  };

  const getMarkdownViewForCm = (cmView: EditorView): MarkdownView | null => {
    const leaves = plugin.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (view instanceof MarkdownView) {
        // @ts-expect-error Obsidian exposes internal CodeMirror 6 view as .cm
        if (view.editor?.cm === cmView) {
          return view;
        }
      }
    }
    return null;
  };

  const requestCompletion = async (
    view: EditorView,
    options: { manual: boolean; prefetch: boolean }
  ) => {
    if (!options.manual && !plugin.settings.autoTrigger) {
      return;
    }
    if (options.prefetch && !plugin.settings.prefetchOnSentenceEnd) {
      return;
    }

    const mdView = getMarkdownViewForCm(view);
    const activeFile = mdView?.file ?? null;
    if (!activeFile) {
      return;
    }

    const docSnap = view.state.doc;
    const versionSnap = getDocVersion(view);
    const activeFilePath = activeFile.path;
    const fullText = docSnap.toString();

    if (
      isAiDisabledFromRawText(fullText, parseYaml) ||
      isAiDisabledForFile(plugin.app, activeFile)
    ) {
      if (options.manual) {
        new Notice("当前笔记已设置 ai: off，已跳过补全。");
      }
      return;
    }

    const sel = view.state.selection.main;
    if (!sel.empty) return;
    const cursorPos = sel.head;
    if (!fullText.slice(0, cursorPos).trim()) {
      if (options.manual) {
        new Notice("请先输入少量前文，再触发段落补全。");
      }
      return;
    }

    const ctrl = new AbortController();

    if (options.prefetch) {
      cancelPrefetch(view);
      prefetchControllers.set(view, ctrl);
    } else {
      cancelForeground(view);
      controllers.set(view, ctrl);
      view.dispatch({ effects: setGhostLoadingEffect.of(true) });
      plugin.setStatusText("生成续写中...");
    }

    try {
      const ctx = await buildContextForDoc(
        plugin.app,
        activeFile,
        fullText,
        cursorPos,
        plugin.settings
      );

      if (ctrl.signal.aborted) return;
      if (!options.prefetch && controllers.get(view) !== ctrl) return;
      if (options.prefetch && prefetchControllers.get(view) !== ctrl) return;

      // Re-verify document immutability, cursor, mode, and privacy right before network send
      if (!options.manual && !plugin.settings.autoTrigger) return;
      const latestView = getMarkdownViewForCm(view);
      const latestFile = latestView?.file ?? null;
      const preSendSel = view.state.selection.main;
      if (
        !latestFile ||
        latestFile.path !== activeFilePath ||
        view.state.doc !== docSnap ||
        getDocVersion(view) !== versionSnap ||
        !preSendSel.empty ||
        preSendSel.head !== cursorPos ||
        isAiDisabledFromRawText(view.state.doc.toString(), parseYaml) ||
        isAiDisabledForFile(plugin.app, latestFile)
      ) {
        return;
      }

      const res = await plugin.bridge.complete(
        {
          engine: plugin.settings.defaultEngine,
          vaultNamespace: ctx.vaultNamespace,
          documentPath: ctx.documentPath,
          prefix: ctx.prefix,
          suffix: ctx.suffix,
          headingPath: ctx.headingPath,
          linkedContext: ctx.linkedContext,
          styleGuide: ctx.styleGuide,
          maxChars: plugin.settings.maxChars,
          prefetch: options.prefetch,
          models: {
            antigravity: plugin.settings.antigravityModel,
            codex: plugin.settings.codexModel,
          },
        },
        ctrl.signal
      );

      if (ctrl.signal.aborted || options.prefetch) {
        return;
      }
      if (controllers.get(view) !== ctrl) return;

      const postFile = getMarkdownViewForCm(view)?.file ?? null;
      const currentHead = view.state.selection.main.head;

      if (
        (!options.manual && !plugin.settings.autoTrigger) ||
        !postFile ||
        postFile.path !== activeFilePath ||
        view.state.doc !== docSnap ||
        getDocVersion(view) !== versionSnap ||
        !view.state.selection.main.empty ||
        currentHead !== cursorPos ||
        view.composing ||
        composingViews.has(view) ||
        isAiDisabledFromRawText(view.state.doc.toString(), parseYaml) ||
        isAiDisabledForFile(plugin.app, postFile)
      ) {
        view.dispatch({ effects: setGhostLoadingEffect.of(false) });
        plugin.setStatusText();
        return;
      }

      if (res.candidates && res.candidates.length > 0) {
        view.dispatch({
          effects: setGhostEffect.of({
            pos: cursorPos,
            candidates: res.candidates,
            showBadge: plugin.settings.showInlineBadge,
          }),
        });
        const tag = res.cached ? "缓存" : `${res.latencyMs ?? 0}ms`;
        plugin.setStatusText(`就绪 (${tag})`);
      } else {
        view.dispatch({ effects: clearGhostEffect.of(undefined) });
        plugin.setStatusText();
        if (options.manual) {
          new Notice(res.error || "未生成可用续写内容");
        }
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      if (!options.prefetch && controllers.get(view) === ctrl) {
        view.dispatch({ effects: setGhostLoadingEffect.of(false) });
        plugin.setStatusText("网关离线");
        if (options.manual) {
          new Notice(
            `无法连接本地写作网关 (${plugin.settings.bridgeUrl})，请确认已启动并配置正确令牌`
          );
        }
      }
    } finally {
      if (options.prefetch) {
        if (prefetchControllers.get(view) === ctrl) {
          prefetchControllers.delete(view);
        }
      } else if (controllers.get(view) === ctrl) {
        controllers.delete(view);
      }
    }
  };

  const scheduleAfterInsert = (view: EditorView, insertedText: string) => {
    if (!plugin.settings.autoTrigger) return;

    if (
      plugin.settings.prefetchOnSentenceEnd &&
      SENTENCE_END_RE.test(insertedText)
    ) {
      const head = view.state.selection.main.head;
      const after = view.state.doc.sliceString(
        head,
        Math.min(head + 4, view.state.doc.length)
      );
      if (!after || /^\s/.test(after)) {
        void requestCompletion(view, {
          manual: false,
          prefetch: true,
        });
      }
    }

    cancelForeground(view);
    const timerId = window.setTimeout(() => {
      timers.delete(view);
      if (!plugin.settings.autoTrigger) return;
      if (view.composing || composingViews.has(view)) return;
      void requestCompletion(view, {
        manual: false,
        prefetch: false,
      });
    }, plugin.settings.debounceMs);
    timers.set(view, timerId);
  };

  const pluginExtension = ViewPlugin.fromClass(
    class {
      constructor(private readonly view: EditorView) {
        activeViews.add(view);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) {
          if (update.selectionSet) {
            cancelForeground(update.view);
          }
          return;
        }

        bumpDocVersion(update.view);

        if (update.view.composing || composingViews.has(update.view)) {
          cancelAll(update.view);
          return;
        }

        const isUserType = update.transactions.some(
          (tr) => tr.isUserEvent("input.type") || tr.isUserEvent("input")
        );
        if (!isUserType) {
          cancelAll(update.view);
          return;
        }

        let insertedText = "";
        let insertCount = 0;
        let hasDelete = false;
        update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          if (toA > fromA) hasDelete = true;
          insertedText += inserted.toString();
          insertCount++;
        });
        if (hasDelete || insertCount !== 1 || !insertedText) {
          cancelAll(update.view);
          return;
        }

        scheduleAfterInsert(update.view, insertedText);
      }

      destroy() {
        cancelAll(this.view);
        activeViews.delete(this.view);
      }
    }
  );

  const imeHandlers = EditorView.domEventHandlers({
    compositionstart(_event, view) {
      composingViews.add(view);
      compositionStartVersion.set(view, getDocVersion(view));
      cancelAll(view);
      view.dispatch({ effects: clearGhostEffect.of(undefined) });
    },
    compositionend(_event, view) {
      const startVer = compositionStartVersion.get(view) ?? getDocVersion(view);
      composingViews.delete(view);
      queueMicrotask(() => {
        if (view.composing || composingViews.has(view)) return;
        if (!plugin.settings.autoTrigger) return;
        // Only schedule if the committed composition actually changed the document
        if (getDocVersion(view) === startVer) return;
        const head = view.state.selection.main.head;
        if (head <= 0) return;
        const lastChar = view.state.doc.sliceString(head - 1, head);
        if (lastChar) {
          scheduleAfterInsert(view, lastChar);
        }
      });
    },
  });

  const triggerManual = (view: EditorView) => {
    if (view.composing || composingViews.has(view)) {
      new Notice("请先完成中文输入法上屏，再触发续写。");
      return;
    }
    void requestCompletion(view, { manual: true, prefetch: false });
  };

  return {
    extensions: [pluginExtension, imeHandlers],
    triggerManual,
    cancelAllViews,
  };
}
