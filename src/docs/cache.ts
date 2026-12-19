export interface LruCacheOptions {
  maxEntries?: number
  maxBytes?: number
}

interface CacheItem<V> {
  value: V
  bytes: number
}

export class LruCache<V> {
  private readonly maxEntries: number
  private readonly maxBytes: number
  private map = new Map<string, CacheItem<V>>()
  private bytes = 0

  constructor(options?: LruCacheOptions) {
    this.maxEntries = options?.maxEntries ?? 300
    this.maxBytes = options?.maxBytes ?? 64 * 1024 * 1024
  }

  get size(): number {
    return this.map.size
  }

  get totalBytes(): number {
    return this.bytes
  }

  get(key: string): V | undefined {
    const item = this.map.get(key)
    if (!item) return undefined
    this.map.delete(key)
    this.map.set(key, item)
    return item.value
  }

  set(key: string, value: V, byteSize: number): void {
    const safeBytes = Math.max(0, byteSize)
    if (safeBytes > this.maxBytes) return

    const prev = this.map.get(key)
    if (prev) {
      this.bytes -= prev.bytes
      this.map.delete(key)
    }

    this.map.set(key, { value, bytes: safeBytes })
    this.bytes += safeBytes

    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next()
      if (oldest.done) break
      const evicted = this.map.get(oldest.value)!
      this.map.delete(oldest.value)
      this.bytes -= evicted.bytes
    }
  }

  deleteByPrefix(prefix: string): number {
    let removed = 0
    for (const [key, item] of Array.from(this.map.entries())) {
      if (key.startsWith(prefix)) {
        this.map.delete(key)
        this.bytes -= item.bytes
        removed++
      }
    }
    return removed
  }

  clear(): void {
    this.map.clear()
    this.bytes = 0
  }
}
