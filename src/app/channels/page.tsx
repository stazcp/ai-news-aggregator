import type { Metadata } from 'next'
import Link from 'next/link'
import { ArrowLeft, Youtube } from 'lucide-react'
import ChannelsClient from '@/components/Channels/ChannelsClient'
import { Card, CardContent } from '@/components/ui/card'
import { isProjectPaused } from '@/lib/config/projectState'
import { getGoogleOAuthConfig } from '@/lib/youtube/google'
import { getOwnerEmails } from '@/lib/youtube/ownerAuth'

export const revalidate = 0

export function generateMetadata(): Metadata {
  if (!isYouTubeConfigured()) {
    return {
      title: 'YouTube channels — coming soon',
      description: 'Videos from selected channels will appear here alongside the news.',
    }
  }
  return {
    title: 'YouTube Channels - AI News Aggregator',
    description: 'Choose which YouTube channels to include in your news feed.',
  }
}

/**
 * Server-only: YouTube is usable once Google OAuth is fully configured and at
 * least one valid owner address is listed. Only this boolean reaches the
 * client; which variables are missing never does.
 */
function isYouTubeConfigured(): boolean {
  return getGoogleOAuthConfig() !== null && getOwnerEmails().length > 0
}

function ComingSoon() {
  return (
    <main className="container mx-auto px-4 py-8 max-w-3xl">
      <div className="mb-8">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to news
        </Link>
        <h1 className="mt-4 text-3xl font-extrabold tracking-tight sm:text-4xl">
          YouTube channels — coming soon
        </h1>
      </div>
      <Card>
        <CardContent className="py-10 text-center space-y-4">
          <Youtube className="size-10 mx-auto text-red-500" aria-hidden="true" />
          <p className="text-muted-foreground max-w-md mx-auto">
            Videos from selected channels will appear here alongside the news.
          </p>
        </CardContent>
      </Card>
    </main>
  )
}

export default function ChannelsPage() {
  if (isProjectPaused()) {
    return (
      <main className="min-h-screen bg-stone-950 text-stone-100">
        <div className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-20">
          <p className="mb-4 text-sm uppercase tracking-[0.3em] text-stone-400">Project Paused</p>
          <h1 className="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
            AI News Aggregator is offline.
          </h1>
          <p className="mt-6 max-w-2xl text-base leading-7 text-stone-300 sm:text-lg">
            Channel management is unavailable while the project is paused.
          </p>
        </div>
      </main>
    )
  }

  if (!isYouTubeConfigured()) return <ComingSoon />

  return <ChannelsClient />
}
