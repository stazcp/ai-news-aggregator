import type { CategoryDigest } from '@/lib/utils'

export function Heading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="display text-3xl sm:text-5xl">
      {children}
    </h2>
  )
}

/** The day or a topic in a few sentences. */
export default function Brief({ topic, digest }: { topic: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title" className="bg-hot p-5 text-background sm:p-9">
      <Heading id="brief-title">{topic ? `${topic} in brief` : 'Today in brief'}</Heading>
      <div className="mt-5">
        {digest.lede && <p className="max-w-[52ch] text-xl leading-snug font-semibold text-balance sm:text-2xl">{digest.lede}</p>}
        {digest.takeaways.length > 0 && (
          <ul className="mt-4 grid gap-x-8 gap-y-3 md:grid-cols-3">
            {digest.takeaways.map((item) => (
              <li key={item} className="border-t-2 border-background pt-3 font-medium">
                {item}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-5 text-sm font-medium">Written by AI from today&apos;s stories.</p>
      </div>
    </section>
  )
}
