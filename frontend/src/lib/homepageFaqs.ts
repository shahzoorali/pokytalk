/**
 * Homepage FAQ. Rendered visibly in HomepageInfoSection and emitted as
 * FAQPage structured data from app/page.tsx — both read this one list, since
 * Google requires FAQ markup to match the visible content exactly.
 *
 * Answers are written to be quotable on their own: AI search engines lift
 * single answers out of context, so each one restates what Pokytalk is.
 */
export const HOMEPAGE_FAQS: Array<{ question: string; answer: string }> = [
  {
    question: 'What is Pokytalk?',
    answer:
      'Pokytalk is a free, voice-only random chat website. Tap Call and you are connected to a random stranger somewhere in the world for a live voice conversation — no video, no profile and no sign-up.',
  },
  {
    question: 'Is Pokytalk free?',
    answer:
      'Yes. Pokytalk is completely free to use, with no account, subscription or call limits.',
  },
  {
    question: 'Do I need to create an account?',
    answer:
      'No. Pokytalk works without registration. Your browser keeps an anonymous ID so features like Call Back work, but you never enter a name, email or phone number.',
  },
  {
    question: 'Are Pokytalk calls recorded?',
    answer:
      'No. Calls are not recorded. Audio is sent directly between the two browsers using WebRTC, and is only relayed through a server when a network blocks direct connections. Text messages sent during a call are discarded shortly after it ends.',
  },
  {
    question: 'Can I choose who I talk to?',
    answer:
      'You can pick one or more countries to match with before calling. Matching is otherwise random, and you can press Next at any time to move on to someone new.',
  },
  {
    question: 'Does Pokytalk work on my phone?',
    answer:
      'Yes. Pokytalk runs in any modern mobile or desktop browser, including Chrome, Safari and Firefox, with no app download. You only need to allow microphone access.',
  },
  {
    question: 'How do I stay safe on Pokytalk?',
    answer:
      'Pokytalk is for adults 18 and over. Never share personal details like your address or phone number. You can end a call instantly, and the Safety button lets you report and block anyone who behaves badly.',
  },
]
