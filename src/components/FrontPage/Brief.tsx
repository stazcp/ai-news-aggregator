import type { CategoryDigest } from '@/lib/utils'

/** The stored digest: the day in a sentence and up to three points. */
export default function Brief({ title, digest }: { title: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title">
      <h2 id="brief-title" className="text-xl font-bold tracking-tight">
        {title}
      </h2>
      {digest.lede && <p className="mt-2 font-serif text-lg leading-relaxed">{digest.lede}</p>}
      {digest.takeaways.length > 0 && (
        <ul className="mt-3">
          {digest.takeaways.map((item) => (
            <li key={item} className="border-t py-3 font-serif text-base leading-relaxed">
              {item}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[13px] text-muted-foreground">Written by AI from today&apos;s stories.</p>
    </section>
  )
}
