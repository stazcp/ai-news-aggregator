import type { CategoryDigest } from '@/lib/utils'

export function Heading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="display text-3xl sm:text-4xl">
      {children}
    </h2>
  )
}

/** The day or a topic in a few sentences. */
export default function Brief({ topic, digest }: { topic: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title" className="brackets relative bg-card p-7 [--mark:var(--hot)] sm:p-9">
      <Heading id="brief-title">{topic ? `${topic} in brief` : 'Today in brief'}</Heading>
      <div className="mt-4">
        {digest.lede && <p className="max-w-[52ch] text-xl leading-tight font-semibold text-balance sm:text-2xl">{digest.lede}</p>}
        {digest.takeaways.length > 0 && (
          <ul className="mt-4 grid gap-x-8 gap-y-3 md:grid-cols-3">
            {digest.takeaways.map((item) => (
              <li key={item} className="border-t border-line pt-3 leading-snug text-muted-foreground">
                {item}
              </li>
            ))}
          </ul>
        )}
        <p className="readout mt-5">Written by AI from today&apos;s stories.</p>
      </div>
    </section>
  )
}
