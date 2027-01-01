/** The host of a web address; null for anything a browser should not be sent to. */
export function webHost(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? hostname.toLowerCase() : null
  } catch {
    return null
  }
}
