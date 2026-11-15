// The only CodeMirror surface the composer uses. Re-exported as one ES module
// (public/vendor/cm6.js) so the client loads a single vendored file.
export { EditorState, EditorSelection, Annotation, Prec, StateField, RangeSetBuilder } from '@codemirror/state';
export {
  EditorView, keymap, placeholder, Decoration, ViewPlugin, WidgetType, drawSelection,
} from '@codemirror/view';
export { history, historyKeymap, defaultKeymap, indentWithTab, insertNewline } from '@codemirror/commands';
export { Language, LanguageSupport, defineLanguageFacet, syntaxTree, ensureSyntaxTree } from '@codemirror/language';
export { parser as markdownParser, GFM, Strikethrough, TaskList } from '@lezer/markdown';
