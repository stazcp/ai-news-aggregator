import { NextResponse } from 'next/server'
import { fetchAllNews } from '@/lib/news/newsService'
import { getCachedData, setCachedData } from '@/lib/cache'
import { Article } from '@/types'
import { isProjectPaused } from '@/lib/config/projectState'

const NEWS_CACHE_KEY = 'news-route-all'

export async function GET(request: Request) {
  if (isProjectPaused()) {
    return NextResponse.json(
      { error: 'Project paused. News ingestion has been disabled.' },
      { status: 410 }
    )
  }

  const { searchParams } = new URL(request.url)
  const category = searchParams.get('category')
  const page = parseInt(searchParams.get('page') || '1')
  const limit = parseInt(searchParams.get('limit') || '20')

  // The cached value is the full feed whatever the query, so one fixed key;
  // query-shaped keys would only multiply copies and churn the memory cache.
  let articles: Article[] = await getCachedData(NEWS_CACHE_KEY)
  if (!articles) {
    articles = await fetchAllNews()
    await setCachedData(NEWS_CACHE_KEY, articles, 300)
  }

  const filtered = category ? articles.filter((article) => article.category === category) : articles

  const startIndex = (page - 1) * limit
  const paginatedArticles = filtered.slice(startIndex, startIndex + limit)

  return NextResponse.json({
    articles: paginatedArticles,
    totalResults: filtered.length,
    page,
    totalPages: Math.ceil(filtered.length / limit),
  })
}
