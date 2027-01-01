import type { CategoryDigest } from '@/lib/utils'

/** The day or a topic in a few sentences. */
export default function Brief({ topic, digest }: { topic: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title" className="gutter py-3">
      <div className="border-l-4 border-hot pl-4 sm:pl-6">
        <h2 id="brief-title" className="display text-2xl">
          {topic ? `${topic} in brief` : 'Today in brief'}
        </h2>
        {digest.lede && (
          <p className="mt-2 max-w-[60ch] text-lg leading-snug font-medium">{digest.lede}</p>
        )}
        {digest.takeaways.length > 0 && (
          <ul className="mt-3 grid gap-x-8 gap-y-2.5 md:grid-cols-3">
            {digest.takeaways.map((item) => (
              <li key={item} className="border-t pt-2.5 leading-snug text-muted-foreground">
                {item}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-sm text-muted-foreground">
          Written by AI from today&apos;s stories.
        </p>
      </div>
    </section>
  )
}
