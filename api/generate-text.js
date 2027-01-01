const fs = require('fs');
const path = require('path');

// Hlavní zdroj: Google Gemini. Volitelně Mistral, pokud je nastaven MISTRAL_API_KEY.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'mistral-small-2603';

// Archiv vygenerovaných hlášek v Upstash Redis (integrace ve Vercelu). Vercel může proměnným
// přidat vlastní předponu (např. STORAGE_KV_REST_API_URL), proto se hledají podle konce názvu.
function findEnv(suffixes) {
    for (const suffix of suffixes) {
        if (process.env[suffix]) return suffix;
        const name = Object.keys(process.env).find(k => k.endsWith('_' + suffix) && process.env[k]);
        if (name) return name;
    }
    return null;
}
const REDIS_URL_VAR = findEnv(['KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL']);
const REDIS_TOKEN_VAR = findEnv(['KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN']);
const REDIS_URL = REDIS_URL_VAR && process.env[REDIS_URL_VAR];
const REDIS_TOKEN = REDIS_TOKEN_VAR && process.env[REDIS_TOKEN_VAR];
const REDIS_KEY = 'jachymov:fakta';   // nový archiv po změně promptu z vtipů na fakta
const ARCHIVE_SIZE = 200;
const RECENT_COUNT = 30;   // kolik posledních faktů se posílá modelu, aby je neopakoval

const TOPICS = [
    'těžba stříbra', 'ražba tolarů', 'uran a radium', 'radonové lázně', 'hornické zvyky', 'štoly a doly',
    'městská architektura', 'kostely a kaple', 'osobnosti města', 'latinská škola a knihovna', 'řemesla a krajky',
    'železnice a lanovka', 'Klínovec a okolní vrchy', 'zaniklé obce', 'příroda a rašeliniště', 'počasí a zimy',
    'požáry a pohromy', 'pracovní tábory 50. let', 'okolní města Krušných hor', 'geologie a minerály',
];

// prompt.md a hlasky.json se do funkce přibalují přes "includeFiles" ve vercel.json
function readBundled(name) {
    for (const file of [path.join(__dirname, '..', name), path.join(process.cwd(), name)]) {
        if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    }
    return null;
}

// Prompt z prompt.md; přepsat ho jde jen proměnnou AI_PROMPT (starší MISTRAL_PROMPT se už nepoužívá)
function loadPrompt() {
    const fromEnv = (process.env.AI_PROMPT || '').trim();
    return fromEnv || (readBundled('prompt.md') || '').trim();
}

function seedJokes() {
    try {
        return JSON.parse(readBundled('hlasky.json') || '[]').filter(t => typeof t === 'string' && t.trim());
    } catch (e) {
        return [];
    }
}

const pick = list => list[Math.floor(Math.random() * list.length)];

const wordSet = text => new Set(text.toLowerCase().replace(/https?:\/\/\S+/g, ' ').match(/[\p{L}\d]{4,}/gu) || []);

// Stejný nebo jen lehce přeformulovaný fakt: společná většina slov kratšího z textů
function isRepeat(text, recent) {
    const a = wordSet(text);
    return recent.some(other => {
        const b = wordSet(other);
        const smaller = Math.min(a.size, b.size);
        if (!smaller) return text.trim() === other.trim();
        return [...a].filter(w => b.has(w)).length / smaller >= 0.6;
    });
}

// Model místo samotného faktu vysvětluje, proč nenašel zadané téma
const isComment = text => /vzhledem k tomu, že|uvádím|(vybrané|zadané|uvedené|dostupné) zdroje ne/i.test(text);

function buildPrompt(basePrompt, recent) {
    let prompt = `${basePrompt}\n\nTentokrát zvol téma: ${pick(TOPICS)}. Pokud k němu ve zdrojích nic není, mlčky vyber jiné, které ve zdrojích je. Odpověz jen samotnou větou s faktem a zdrojem; výběr tématu ani zdroje nekomentuj.`;
    if (recent.length) {
        prompt += '\n\nTyto fakty už zazněly, neopakuj je ani jinými slovy:\n' + recent.map(t => '- ' + t.replace(/\s+/g, ' ').slice(0, 300)).join('\n');
    }
    return prompt;
}

async function redis(command) {
    if (!REDIS_URL || !REDIS_TOKEN) return null;
    const response = await fetch(REDIS_URL, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error('Redis HTTP ' + response.status);
    return (await response.json()).result;
}

async function askGemini(prompt) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) return null;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
    // url_context: Gemini si načte stránky uvedené v promptu (palfi.cz, jachymov-joachimsthal.cz)
    const call = withUrls => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9 },
            ...(withUrls ? { tools: [{ url_context: {} }] } : {}),
        }),
    });
    let withUrls = process.env.GEMINI_URL_CONTEXT !== '0';
    let response = await call(withUrls);
    if (response.status === 400 && withUrls) {
        // model načítání stránek nepodporuje – zkusit bez něj
        withUrls = false;
        response = await call(false);
    }
    if (response.status === 429) {
        await new Promise(r => setTimeout(r, 1500));
        response = await call(withUrls);
    }
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch (e) { throw new Error(`Gemini HTTP ${response.status}: ${raw.slice(0, 200)}`); }
    if (!response.ok || data.error) throw new Error(`Gemini HTTP ${response.status} (${GEMINI_MODEL}): ${data.error?.message || raw.slice(0, 200)}`);
    const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini vrátil prázdnou odpověď');
    return text;
}

async function askMistral(prompt) {
    const key = process.env.MISTRAL_API_KEY;
    if (!key) return null;
    const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
        body: JSON.stringify({ model: MISTRAL_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.7 }),
    });
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch (e) { throw new Error(`Mistral HTTP ${response.status}: ${raw.slice(0, 200)}`); }
    const text = data.choices?.[0]?.message?.content;
    if (!response.ok || typeof text !== 'string' || !text.trim()) throw new Error(`Mistral HTTP ${response.status} (${MISTRAL_MODEL}): ${data.message || raw.slice(0, 200)}`);
    return text.trim();
}

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');

    const basePrompt = loadPrompt();
    const errors = [];

    let archived = [];
    try {
        // z přeformulovaných kopií téhož faktu zůstane jen nejnovější
        for (const text of await redis(['LRANGE', REDIS_KEY, 0, ARCHIVE_SIZE - 1]) || []) {
            if (!isComment(text) && !isRepeat(text, archived)) archived.push(text);
        }
    } catch (e) {
        errors.push('Archiv: ' + e.message);
    }
    const recent = archived.slice(0, RECENT_COUNT);

    if (basePrompt) {
        for (const ask of [askGemini, askMistral]) {
            try {
                let text = await ask(buildPrompt(basePrompt, recent));
                if (!text) continue;
                // zopakovaný fakt nebo komentář: jeden další pokus s jiným tématem
                const rejected = t => isComment(t) || isRepeat(t, recent);
                if (rejected(text)) text = await ask(buildPrompt(basePrompt, [text, ...recent]));
                if (rejected(text)) {
                    errors.push('AI opakuje už použitý fakt nebo komentuje zdroje');
                    continue;
                }
                // uložit do archivu (chyba archivu nesmí shodit odpověď)
                try {
                    await redis(['LPUSH', REDIS_KEY, text]);
                    await redis(['LTRIM', REDIS_KEY, 0, ARCHIVE_SIZE - 1]);
                } catch (e) {
                    console.warn('Archiv hlášek:', e.message);
                }
                res.setHeader('X-Hlaska-Source', 'ai');
                return res.status(200).send(text);
            } catch (e) {
                errors.push(e.message);
            }
        }
        if (!process.env.GEMINI_API_KEY && !process.env.MISTRAL_API_KEY) errors.push('Není nastaven GEMINI_API_KEY');
    } else {
        errors.push('Chybí prompt.md');
    }
    if (errors.length) console.warn('AI hláška nedostupná:', errors.join(' | '));

    // záloha: fakt z archivu, jinak ze sady v repozitáři
    if (archived.length) {
        res.setHeader('X-Hlaska-Source', 'archiv');
        return res.status(200).send(pick(archived));
    }
    const seed = seedJokes();
    if (seed.length) {
        res.setHeader('X-Hlaska-Source', 'zaloha');
        return res.status(200).send(pick(seed));
    }
    return res.status(502).send('Chyba: ' + errors.join(' | '));
};
