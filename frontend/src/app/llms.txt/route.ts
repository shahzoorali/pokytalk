import { articles } from '@/lib/blogArticles'
import { HOMEPAGE_FAQS } from '@/lib/homepageFaqs'
import { SITE_URL } from '@/lib/seo'

/**
 * /llms.txt (llmstxt.org): a plain-markdown summary of the site for LLM-based
 * search and assistants. Generated at build time from the same sources as the
 * sitemap and homepage FAQ so it cannot drift from the real pages.
 */
export const dynamic = 'force-static'

export function GET() {
  const lines = [
    '# Pokytalk',
    '',
    '> Pokytalk is a free, voice-only random chat website. Tap Call to be connected to a random stranger anywhere in the world for a live voice conversation, with no video, no profile and no sign-up. It runs in any modern browser on phone or desktop.',
    '',
    'Key facts:',
    '- Free, no account or registration required; adults 18+ only.',
    '- Voice only (no video). Optional text chat during a call.',
    '- Peer-to-peer audio over WebRTC; calls are not recorded.',
    '- Optional country filter; "Next" skips to a new stranger instantly.',
    '- Safety tools: report and block from inside any call.',
    '',
    '## Main pages',
    '',
    `- [Pokytalk – free random voice chat](${SITE_URL}/): start a call`,
    `- [Omegle alternative](${SITE_URL}/omegle-alternative/): how Pokytalk compares to Omegle-style sites`,
    `- [Talk to strangers](${SITE_URL}/talk-to-strangers/): talking to strangers online by voice`,
    `- [Voice chat](${SITE_URL}/voice-chat/): anonymous voice chat in the browser`,
    `- [Blog](${SITE_URL}/blog/): guides on safety, etiquette and conversation`,
    '',
    '## FAQ',
    '',
    ...HOMEPAGE_FAQS.flatMap((f) => [`### ${f.question}`, '', f.answer, '']),
    '## Articles',
    '',
    ...articles.map((a) => `- [${a.title}](${SITE_URL}/blog/${a.slug}/): ${a.excerpt}`),
    '',
    '## Optional',
    '',
    `- [Privacy policy](${SITE_URL}/privacy/)`,
    `- [Terms of service](${SITE_URL}/terms/)`,
    '',
  ]

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}
