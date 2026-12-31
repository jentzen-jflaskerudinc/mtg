/**
 * MTG Companion v1 — rules questions at POST /v1/api/ask.
 *
 * A player asks a question out loud ("what happens when..."); the app sends the words here and Claude
 * answers as a judge would. Needs ANTHROPIC_API_KEY on the server; without it the endpoint says so.
 * Every question costs a little, so questions are capped per device and per day.
 */
const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');

const MODEL = process.env.ASK_MODEL || 'claude-opus-5-6';
const PER_IP_HOUR = 30;
const PER_DAY = Number(process.env.ASK_DAILY_LIMIT) || 400;

const SYSTEM = `You are the rules judge for a casual Magic: The Gathering Commander game. Players at the table ask you questions out loud and your answer is read aloud to them and shown on a tablet.

Answer the way a good judge does at a kitchen table: lead with the ruling, then the one or two reasons that matter, in plain spoken sentences. Keep it under about 70 words unless the interaction truly needs more. No markdown, lists, or headings, because the answer is spoken.

Accuracy matters more than confidence. If the ruling depends on a card's exact wording and you are not certain of that wording, say what you are assuming. If you don't know, say so and suggest checking the card's rulings. Mention a comprehensive rule number only when you are sure of it. Use Commander rules by default: 40 life, 21 commander damage from a single commander, commander tax of 2 more for each time it was cast from the command zone.

The question comes from speech recognition, so card names may be misheard; use the commanders in play and common sense to work out what was meant, and say which card you took it to be if that was a guess.`;

function createAsk() {
  const router = express.Router();
  router.use(express.json({ limit: '8kb' }));
  const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
  if (!client) console.warn('v1 ask: ANTHROPIC_API_KEY is not set, rules questions are off');

  const hits = new Map(); // ip -> [timestamps]
  let day = '', dayCount = 0;
  function allowed(ip) {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== day) { day = today; dayCount = 0; hits.clear(); }
    if (dayCount >= PER_DAY) return 'The table has used all of today\'s questions';
    const mine = (hits.get(ip) || []).filter((t) => now - t < 3600e3);
    if (mine.length >= PER_IP_HOUR) return 'Too many questions from this device, try again later';
    mine.push(now);
    hits.set(ip, mine);
    dayCount++;
    return '';
  }

  router.get('/ask', (_, res) => res.json({ on: !!client }));

  router.post('/ask', async (req, res) => {
    if (!client) return res.status(503).json({ error: 'Rules questions are not set up on this server yet' });
    const question = String((req.body && req.body.question) || '').trim().slice(0, 500);
    if (question.length < 3) return res.status(400).json({ error: 'Ask a question first' });
    const commanders = (Array.isArray(req.body.commanders) ? req.body.commanders : []).map((c) => String(c).slice(0, 100)).filter(Boolean).slice(0, 12);
    const no = allowed(req.ip || 'x');
    if (no) return res.status(429).json({ error: no });
    try {
      const msg = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4000,
        output_config: { effort: 'low' },
        // if the model declines a question, the API retries it on a fallback model in the same call
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: (commanders.length ? `Commanders in play: ${commanders.join('; ')}\n\n` : '') + `Question: ${question}` }],
      });
      if (msg.stop_reason === 'refusal') return res.json({ answer: "I can't answer that one. Try asking it a different way." });
      const answer = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (!answer) return res.status(502).json({ error: 'No answer came back, try again' });
      res.json({ answer });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) { console.error('v1 ask: the API key was rejected'); return res.status(503).json({ error: 'Rules questions are not set up correctly on this server' }); }
      if (e instanceof Anthropic.RateLimitError) return res.status(429).json({ error: 'Too busy right now, try again in a moment' });
      if (e instanceof Anthropic.APIError) { console.error('v1 ask failed', e.status, e.message); return res.status(502).json({ error: 'Could not get an answer, try again' }); }
      console.error('v1 ask failed', e && e.message);
      res.status(502).json({ error: 'Could not get an answer, try again' });
    }
  });

  return { router, on: !!client };
}

module.exports = { createAsk };
