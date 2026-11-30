import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { EditorState, Compartment, Transaction, type Extension } from "@codemirror/state";
import { undo, redo } from "@codemirror/commands";
import { cpp } from "@codemirror/lang-cpp";
import { oneDark } from "@codemirror/theme-one-dark";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import type { ShaderError } from "./renderer";

export class CodeEditor {
  readonly view: EditorView;
  private readOnly = new Compartment();
  private silent = false;
  private extensions: Extension[];

  constructor(parent: HTMLElement, opts: { onChange: (code: string) => void; onRun: () => void }) {
    this.extensions = [
      basicSetup,
      cpp(),
      oneDark,
      EditorView.lineWrapping,
      this.readOnly.of(EditorState.readOnly.of(false)),
      keymap.of([
        { key: "Mod-Enter", run: () => (opts.onRun(), true) },
        { key: "Mod-s", run: () => (opts.onRun(), true) },
      ]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !this.silent) opts.onChange(this.code);
      }),
    ];
    this.view = new EditorView({ parent, state: EditorState.create({ doc: "", extensions: this.extensions }) });
  }

  /** Load a document with a fresh undo history (used when switching shaders). */
  load(code: string) {
    const ro = this.view.state.readOnly;
    this.view.setState(EditorState.create({ doc: code, extensions: this.extensions }));
    if (ro) this.setReadOnly(true);
  }

  undo() {
    return undo(this.view);
  }

  redo() {
    return redo(this.view);
  }

  get code() {
    return this.view.state.doc.toString();
  }

  /** Replace the whole document. `notify=false` skips the onChange callback. */
  setCode(code: string, notify = false, addToHistory = true) {
    this.silent = !notify;
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: code },
      annotations: Transaction.addToHistory.of(addToHistory),
    });
    this.silent = false;
  }

  setReadOnly(ro: boolean) {
    this.view.dispatch({ effects: this.readOnly.reconfigure(EditorState.readOnly.of(ro)) });
  }

  showErrors(errors: ShaderError[]) {
    const doc = this.view.state.doc;
    const diags: Diagnostic[] = errors.map((e) => {
      const line = doc.line(Math.min(Math.max(e.line, 1), doc.lines));
      return { from: line.from, to: line.to, severity: "error", message: e.message };
    });
    this.view.dispatch(setDiagnostics(this.view.state, diags));
  }

  clearErrors() {
    this.view.dispatch(setDiagnostics(this.view.state, []));
  }
}
