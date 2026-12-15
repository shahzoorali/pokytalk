import type { MetadataRoute } from 'next'
import { SITE_URL } from '@/lib/seo'

/**
 * Generated at build time, replacing the former static public/robots.txt.
 * Rules are a direct port of that file — files in public/ are copied verbatim
 * and would shadow this route, so public/robots.txt was removed.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/admin/'],
      },
      {
        // AI crawlers are welcomed explicitly.
        // Both the training crawlers and the live-answer / search fetchers
        // (OAI-SearchBot, Claude-SearchBot, Perplexity-User, ...) — the latter
        // decide whether Pokytalk can be cited in AI search answers.
        userAgent: [
          'GPTBot',
          'OAI-SearchBot',
          'ChatGPT-User',
          'ClaudeBot',
          'Claude-SearchBot',
          'Claude-User',
          'anthropic-ai',
          'Claude-Web',
          'PerplexityBot',
          'Perplexity-User',
          'Google-Extended',
          'Applebot',
          'Applebot-Extended',
          'Bingbot',
          'DuckAssistBot',
          'meta-externalagent',
          'CCBot',
        ],
        allow: '/',
        disallow: '/admin/',
      },
      {
        // Commercial SEO scrapers.
        userAgent: ['AhrefsBot', 'SemrushBot'],
        disallow: '/',
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  }
}
