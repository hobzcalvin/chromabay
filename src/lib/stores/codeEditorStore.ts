import { writable } from 'svelte/store';

/** The Code node whose program is open in the full-screen code editor (null: editor closed). */
export const codeEditorNodeId = writable<string | null>(null);
