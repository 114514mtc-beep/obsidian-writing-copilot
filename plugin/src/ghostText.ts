import { Prec, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  KeyBinding,
  WidgetType,
  keymap,
} from "@codemirror/view";
import { findNextClauseEnd } from "./textUtils";
import { Candidate } from "./types";

export { findNextClauseEnd };

export interface GhostState {
  pos: number | null;
  candidates: Candidate[];
  activeIndex: number;
  loading: boolean;
  showBadge: boolean;
}

const EMPTY_GHOST: GhostState = {
  pos: null,
  candidates: [],
  activeIndex: 0,
  loading: false,
  showBadge: true,
};

export const setGhostEffect = StateEffect.define<{
  pos: number;
  candidates: Candidate[];
  showBadge: boolean;
}>();

export const clearGhostEffect = StateEffect.define<void>();
export const cycleGhostEffect = StateEffect.define<number>();
export const setGhostLoadingEffect = StateEffect.define<boolean>();

class GhostWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly engine: string,
    readonly index: number,
    readonly total: number,
    readonly showBadge: boolean
  ) {
    super();
  }

  eq(other: GhostWidget): boolean {
    return (
      other.text === this.text &&
      other.engine === this.engine &&
      other.index === this.index &&
      other.total === this.total &&
      other.showBadge === this.showBadge
    );
  }

  toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = "owc-ghost-wrapper";
    wrapper.setAttribute("aria-hidden", "true");

    const ghostSpan = document.createElement("span");
    ghostSpan.className = "owc-ghost-text";
    ghostSpan.textContent = this.text;
    wrapper.appendChild(ghostSpan);

    if (this.showBadge) {
      const badge = document.createElement("span");
      badge.className = "owc-ghost-badge";
      const engineLabel = this.engine.toUpperCase();
      const countLabel = this.total > 1 ? ` ${this.index + 1}/${this.total}` : "";
      badge.textContent = `[${engineLabel}${countLabel} · Tab]`;
      wrapper.appendChild(badge);
    }

    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export const ghostStateField = StateField.define<GhostState>({
  create(): GhostState {
    return EMPTY_GHOST;
  },
  update(value, tr): GhostState {
    for (const effect of tr.effects) {
      if (effect.is(clearGhostEffect)) {
        return EMPTY_GHOST;
      }
      if (effect.is(setGhostLoadingEffect)) {
        return { ...value, loading: effect.value };
      }
      if (effect.is(setGhostEffect)) {
        return {
          pos: effect.value.pos,
          candidates: effect.value.candidates,
          activeIndex: 0,
          loading: false,
          showBadge: effect.value.showBadge,
        };
      }
      if (effect.is(cycleGhostEffect)) {
        if (value.candidates.length <= 1) return value;
        const len = value.candidates.length;
        const nextIdx = ((value.activeIndex + effect.value) % len + len) % len;
        return { ...value, activeIndex: nextIdx };
      }
    }

    if (tr.docChanged) {
      if (value.pos !== null && value.candidates.length > 0) {
        let singleInsertText = "";
        let singleInsertFrom = -1;
        let validSimpleInsert = true;

        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          if (fromA !== toA || singleInsertFrom !== -1) {
            validSimpleInsert = false;
            return;
          }
          singleInsertFrom = fromA;
          singleInsertText = inserted.toString();
        });

        if (
          validSimpleInsert &&
          singleInsertFrom === value.pos &&
          singleInsertText.length > 0
        ) {
          const nextPos = value.pos + singleInsertText.length;
          if (
            tr.selection &&
            (!tr.selection.main.empty || tr.selection.main.head !== nextPos)
          ) {
            return EMPTY_GHOST;
          }

          const prevActive = value.candidates[value.activeIndex];
          const remainingCandidates: Candidate[] = [];
          let nextActiveIndex = 0;

          for (const c of value.candidates) {
            if (c.text.startsWith(singleInsertText)) {
              const rem = c.text.slice(singleInsertText.length);
              if (rem.length > 0) {
                if (c === prevActive) {
                  nextActiveIndex = remainingCandidates.length;
                }
                remainingCandidates.push({ ...c, text: rem });
              }
            }
          }
          if (remainingCandidates.length > 0) {
            return {
              ...value,
              pos: nextPos,
              candidates: remainingCandidates,
              activeIndex: nextActiveIndex,
            };
          }
        }
      }
      return EMPTY_GHOST;
    }

    if (tr.selection && (value.pos !== null || value.loading)) {
      const head = tr.selection.main.head;
      if (head !== value.pos || !tr.selection.main.empty) {
        return EMPTY_GHOST;
      }
    }

    return value;
  },
});

export const ghostDecorationExtension = EditorView.decorations.from(
  ghostStateField,
  (state): DecorationSet => {
    if (state.pos === null || state.candidates.length === 0) {
      return Decoration.none;
    }
    const candidate = state.candidates[state.activeIndex];
    if (!candidate || !candidate.text) {
      return Decoration.none;
    }
    const widget = new GhostWidget(
      candidate.text,
      candidate.engine,
      state.activeIndex,
      state.candidates.length,
      state.showBadge
    );
    return Decoration.set([
      Decoration.widget({
        widget,
        side: 1,
      }).range(state.pos),
    ]);
  }
);

export function getActiveGhostCandidate(view: EditorView): {
  pos: number;
  candidate: Candidate;
} | null {
  const st = view.state.field(ghostStateField, false);
  if (!st || st.pos === null || st.candidates.length === 0) return null;
  const candidate = st.candidates[st.activeIndex];
  if (!candidate || !candidate.text) return null;
  return { pos: st.pos, candidate };
}

export function createGhostKeymap(onManualTrigger: (view: EditorView) => void) {
  const bindings: KeyBinding[] = [
    {
      key: "Tab",
      run(view: EditorView): boolean {
        if (view.composing) return false;
        const active = getActiveGhostCandidate(view);
        if (!active) return false;
        const { pos, candidate } = active;
        view.dispatch({
          changes: { from: pos, to: pos, insert: candidate.text },
          selection: { anchor: pos + candidate.text.length },
          effects: clearGhostEffect.of(undefined),
        });
        return true;
      },
    },
    {
      key: "Mod-ArrowRight",
      run(view: EditorView): boolean {
        if (view.composing) return false;
        const active = getActiveGhostCandidate(view);
        if (!active) return false;
        const { pos, candidate } = active;
        const cut = findNextClauseEnd(candidate.text);
        if (cut <= 0) return false;
        const slice = candidate.text.slice(0, cut);
        const remaining = candidate.text.slice(cut);

        view.dispatch({
          changes: { from: pos, to: pos, insert: slice },
          selection: { anchor: pos + slice.length },
          effects: remaining
            ? undefined
            : clearGhostEffect.of(undefined),
        });
        return true;
      },
    },
    {
      key: "Alt-]",
      run(view: EditorView): boolean {
        const st = view.state.field(ghostStateField, false);
        if (!st || st.candidates.length <= 1) return false;
        view.dispatch({ effects: cycleGhostEffect.of(1) });
        return true;
      },
    },
    {
      key: "Alt-[",
      run(view: EditorView): boolean {
        const st = view.state.field(ghostStateField, false);
        if (!st || st.candidates.length <= 1) return false;
        view.dispatch({ effects: cycleGhostEffect.of(-1) });
        return true;
      },
    },
    {
      key: "Escape",
      run(view: EditorView): boolean {
        const active = getActiveGhostCandidate(view);
        if (!active) return false;
        view.dispatch({ effects: clearGhostEffect.of(undefined) });
        return true;
      },
    },
    {
      key: "Alt-\\",
      run(view: EditorView): boolean {
        onManualTrigger(view);
        return true;
      },
    },
  ];

  return Prec.highest(keymap.of(bindings));
}
