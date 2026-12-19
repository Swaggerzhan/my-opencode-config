// Ambient types for host-provided TUI runtime modules resolved by OpenCode's
// bundled SolidJS / OpenTUI environment when loading `./tui`.

declare module "solid-js" {
  export namespace JSX {
    export type Element = unknown
  }
  export const Show: unknown
  export const For: unknown
  export function createMemo<T>(fn: () => T): () => T
  export function createSignal<T>(initial: T): readonly [() => T, (next: T | ((prev: T) => T)) => T]
  export function createEffect(fn: () => void): void
  export function onCleanup(fn: () => void): void
}

declare module "@opentui/solid" {
  export namespace JSX {
    export type Element = unknown
  }
  export function createElement(tag: string): unknown
  export function createTextNode(text: string): unknown
  export function createComponent(component: unknown, props: Record<string, unknown>): unknown
  export function setProp(el: unknown, name: string, value: unknown, prev?: unknown): unknown
  export function insert(parent: unknown, accessor: unknown, marker?: unknown): void
  export function insertNode(parent: unknown, node: unknown): void
  export function effect<T>(fn: (prev?: T) => T, initial?: T): void
}
