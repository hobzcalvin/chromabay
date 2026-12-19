// Reading compiled ChromaScript without the compiler: the header byte layout of the bytecode
// (see native/ScriptVM.h). Kept dependency-free so graph/editor code can use it cheaply.

/** Header flags (byte 2): what the program reads. Mirrors FLAG in lower.ts. */
export const CODE_FLAG = { IN1: 1, IN2: 2, PREV: 4, AUDIO: 8, MOTION: 16, CLOCK: 32 } as const;

/** Flags of compiled code (CODE_FLAG.*) without decoding the whole program: byte 2 of the header. */
export function codeFlags(code: string | undefined | null): number {
  if (!code || code.length < 4) return 0;
  try {
    const head = atob(code.slice(0, 4));
    return head.charCodeAt(0) === 0xc5 ? head.charCodeAt(2) : 0;
  } catch { return 0; }
}
