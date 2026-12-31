import type { CategoryDigest } from '@/lib/utils'

export function Heading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="flex items-center gap-2.5 text-xl font-semibold">
      <span aria-hidden className="h-6 w-1 rounded-full bg-muted-foreground" />
      {children}
    </h2>
  )
}

/** The day or a topic in a few sentences. */
export default function Brief({ topic, digest }: { topic: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title">
      <Heading id="brief-title">{topic ? `${topic} in brief` : 'Today in brief'}</Heading>
      <div className="mt-4 rounded-xl border bg-card p-4 sm:p-6">
        {digest.lede && <p className="max-w-[70ch] text-lg leading-snug font-medium">{digest.lede}</p>}
        {digest.takeaways.length > 0 && (
          <ul className="mt-4 grid gap-x-8 gap-y-3 md:grid-cols-3">
            {digest.takeaways.map((item) => (
              <li key={item} className="border-t pt-3 text-muted-foreground">
                {item}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 text-sm text-muted-foreground">Written by AI from today&apos;s stories.</p>
      </div>
    </section>
  )
}
