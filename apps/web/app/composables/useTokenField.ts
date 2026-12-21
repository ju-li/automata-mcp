import type { ComputedRef, InjectionKey } from 'vue'

/**
 * What every token field in one set of connect steps shares (TokenSnippet):
 * whether the plaintext is on screen, and the one Generate token action that
 * fills them all. Provided by ConnectInstructions.
 */
export interface TokenFieldContext {
  known: ComputedRef<boolean>
  canGenerate: ComputedRef<boolean>
  /** Why not, shown in the field when `canGenerate` is false. */
  reason: ComputedRef<string | undefined>
  generating: ComputedRef<boolean>
  generate: () => void
}

export const TOKEN_FIELD: InjectionKey<TokenFieldContext> = Symbol('token-field')
