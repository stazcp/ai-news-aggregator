# 02. Story pages

**Status: next.**

## Why

A story can be read only while it is among the 60 on the front page. It cannot be found by search, shared with a preview, or linked a week later. Every later feature needs this page.

## What we build

- `/story/[id]`, using the existing `story_clusters.id` (`st-…`), which already stays the same across ingest runs.
- Content: headline, summary, pictures, first seen and last updated, every report grouped by outlet, related stories.
- Built on first request, then cached. Refreshed when the ingest adds reports to the story.
- Title, description and a generated share image per story. A sitemap of stories from the last 30 days.
- The front page panel stays for quick reading. Its address becomes the permanent one, and opening that address directly shows the full page.

## Details

- **Data.** One query by story id over `story_clusters`, `cluster_articles` and `articles`. No new tables.
- **Folded stories.** The ingest sometimes folds one story into another. Add `story_redirects(old_id, new_id, created_at)`, written in the same transaction as the fold, and answer old ids with a permanent redirect.
- **Copyright.** Show headlines, our own summary, and links. Do not show article text beyond a short excerpt.
- **Thin stories.** A story with fewer than 3 outlets is readable but marked `noindex`.

## Out of scope

Timelines (03), comparison (04), comments.

## How it is checked

- A story that left the front page still opens. A folded id redirects. An unknown id gives a real 404.
- A cached story page sends its first byte in under 500 ms.
- A shared link shows headline and image in a preview validator.

## Cost

No AI calls. *Estimate:* well under 1 MB a month for redirects.
