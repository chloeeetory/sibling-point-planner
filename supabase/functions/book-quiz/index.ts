/**
 * Supabase Edge Function: book-quiz  (삼남매 포인트 플래너 v11)
 *
 * 아이가 올린 책 표지 사진을 Google Gemini 로 읽어
 *   ① 책 제목·지은이를 알아내고
 *   ② 아이 학년에 맞는 독서 확인 4지선다 퀴즈 3문제를 만들어 돌려준다.
 *
 * 요청 (POST, JSON)
 *   { imageBase64: string, mimeType?: string, kidName?: string, grade?: string, bookTitleHint?: string }
 *   · imageBase64: data URL 접두사(data:image/jpeg;base64,)가 있어도 되고 없어도 된다
 *   · grade: '초3' | '초5' | '초6' | '3학년' 같은 표기 모두 허용
 *   · bookTitleHint: 아이가 제목을 고쳐 다시 만들 때 넘어오는 힌트
 *
 * 응답 (200, JSON)
 *   { title, author, questions: [{ question, choices: [4], answerIndex: 0~3, explanation }] }
 * 오류 (4xx/5xx, JSON)
 *   { error: '설명', detail?: '...' }
 *
 * 배포 준비
 *   1) supabase secrets set GEMINI_API_KEY=...     (Google AI Studio 키)
 *   2) supabase functions deploy book-quiz --no-verify-jwt
 *      · 앱은 apikey/Authorization 에 Supabase publishable(anon) 키를 넣어 보냅니다.
 *        (JWT 가 아닌 새 publishable 키라 함수 게이트웨이의 JWT 검증을 끄는 --no-verify-jwt 가 필요합니다.
 *         대시보드에서 배포했다면 Functions → book-quiz → Settings 의 'Enforce JWT verification' 을 끕니다.)
 *   3) 배포 전에는 앱이 "AI 퀴즈 연결이 아직 완료되지 않았어요" 안내와 함께
 *      책 제목 + 기억나는 내용 한 줄로 대신 올리는 fallback 으로 동작합니다.
 */

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;   // 8MB (900px JPEG 는 보통 200KB 이하)

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** '초3' · '3학년' · '초등학교 3학년' → '초등학교 3학년' */
function gradeLabel(raw) {
  const s = String(raw || '');
  const m = s.match(/(\d+)/);
  if (!m) return '초등학생';
  const n = parseInt(m[1], 10);
  if (n >= 1 && n <= 6) return `초등학교 ${n}학년`;
  return '초등학생';
}

function buildPrompt({ kidName, grade, bookTitleHint }) {
  const hint = bookTitleHint
    ? `\n- 아이가 책 제목을 "${bookTitleHint}"라고 알려 줬어요. 표지와 맞으면 그 제목을 쓰고, 표지에서 읽은 제목이 다르면 표지에서 읽은 제목을 쓰세요.`
    : '';

  return `당신은 초등학생의 독서 인증을 도와주는 선생님입니다. 사진은 아이가 읽은 책의 표지입니다.

[아이] 이름: ${kidName}, 학년: ${grade}${hint}

[할 일]
1) 표지에서 책 제목(title)과 지은이(author)를 읽어 주세요.
   - 표지에 적힌 글자를 그대로 쓰고, 읽을 수 없으면 빈 문자열("")로 두세요.
   - 출판사·가격·띠지 문구는 제목이 아닙니다. 시리즈 이름보다 책 제목을 우선하세요.
2) 이 책을 아이가 실제로 읽었는지 확인하는 4지선다 퀴즈 3문제를 만드세요.
   - 표지 정보만으로 줄거리를 알 수 있는 아주 유명한 책(예: 해리 포터, 어린 왕자, 빨간 머리 앤, 만복이네 떡집, 강아지똥)은
     등장인물·사건·결말 같은 실제 내용을 확인하는 문제를 내세요.
   - 표지 정보가 부족한 책은 표지의 그림·제목·주제에서 자연스럽게 추론할 수 있는 문제나
     기초 독해(제목의 뜻, 표지에 나온 사물·인물) 문제로 내세요.
     표지에 없는 세부 줄거리를 사실처럼 단정하는 문제는 내지 마세요.
   - 학년 수준: 1~3학년은 쉬운 낱말과 짧은 문장, 4~6학년은 조금 더 긴 문장. 정답은 명확하게 하나만.
   - 오답 보기는 그럴듯하지만 명백히 틀리게 만드세요. "모두 맞다", "알 수 없다" 같은 보기는 쓰지 마세요.
   - answerIndex(정답 번호)는 0~3 에 고르게 흩어지게 하세요. 세 문제 모두 같은 번호가 되면 안 됩니다.
   - explanation 은 초등학생이 읽을 수 있는 한 문장으로 쓰세요.
   - 문제·보기·해설은 모두 한국어로 씁니다.

[출력 형식] 아래 JSON 만 출력하세요. 다른 설명·코드블록 표시는 쓰지 마세요.
{"title":"책 제목","author":"지은이","questions":[{"question":"질문","choices":["보기1","보기2","보기3","보기4"],"answerIndex":0,"explanation":"한 문장 해설"}]}`;
}

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    author: { type: 'STRING' },
    questions: {
      type: 'ARRAY',
      minItems: 3,
      maxItems: 3,
      items: {
        type: 'OBJECT',
        properties: {
          question: { type: 'STRING' },
          choices: { type: 'ARRAY', minItems: 4, maxItems: 4, items: { type: 'STRING' } },
          answerIndex: { type: 'INTEGER', minimum: 0, maximum: 3 },
          explanation: { type: 'STRING' },
        },
        required: ['question', 'choices', 'answerIndex', 'explanation'],
      },
    },
  },
  required: ['title', 'author', 'questions'],
};

/** 모델 응답에서 JSON 만 꺼낸다 (```json … ``` 로 감싸 오는 경우 대비) */
function extractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  try {
    return JSON.parse(body);
  } catch (_) {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch (_e) {
      return null;
    }
  }
}

/** 앱이 믿고 쓸 수 있게 4지선다 3문제로 다듬는다. 형식이 어긋나면 null */
function cleanQuiz(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const list = Array.isArray(parsed.questions) ? parsed.questions : [];
  const questions = [];
  for (const q of list) {
    if (!q || typeof q !== 'object') continue;
    const question = String(q.question || '').trim();
    const choices = Array.isArray(q.choices) ? q.choices.map((c) => String(c == null ? '' : c).trim()) : [];
    const answerIndex = Number(q.answerIndex);
    if (!question || choices.length !== 4 || choices.some((c) => !c)) continue;
    if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex > 3) continue;
    questions.push({
      question,
      choices,
      answerIndex,
      explanation: String(q.explanation || '').trim(),
    });
    if (questions.length === 3) break;
  }
  if (questions.length !== 3) return null;
  return {
    title: String(parsed.title || '').trim().slice(0, 60),
    author: String(parsed.author || '').trim().slice(0, 60),
    questions,
  };
}

Deno.serve(async (req) => {
  // CORS preflight — 항상 200
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: CORS });
  }
  if (req.method !== 'POST') {
    return json({ error: 'POST 요청만 받아요' }, 405);
  }

  let body;
  try {
    body = await req.json();
  } catch (_) {
    return json({ error: 'JSON 본문이 필요해요' }, 400);
  }

  const imageBase64 = String(body?.imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const mimeType = String(body?.mimeType || 'image/jpeg').trim();
  const kidName = String(body?.kidName || '').trim().slice(0, 20) || '아이';
  const bookTitleHint = String(body?.bookTitleHint || '').trim().slice(0, 60);

  if (!imageBase64) return json({ error: 'imageBase64 가 필요해요' }, 400);
  if (!/^image\/(jpeg|jpg|png|webp|heic|heif)$/i.test(mimeType)) {
    return json({ error: '이미지 형식만 올릴 수 있어요', detail: mimeType }, 415);
  }
  if (imageBase64.length > MAX_IMAGE_BYTES) {
    return json({ error: '사진이 너무 커요 (8MB 이하)' }, 413);
  }

  const apiKey = Deno.env.get('GEMINI_API_KEY');
  if (!apiKey) {
    return json({ error: 'GEMINI_API_KEY 가 설정되지 않았어요' }, 500);
  }

  const grade = gradeLabel(body?.grade);
  const prompt = buildPrompt({ kidName, grade, bookTitleHint });

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: mimeType, data: imageBase64 } },
          { text: prompt },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.7,
      topP: 0.9,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      /* 2.5 flash 는 기본으로 '생각'을 하느라 시간·토큰을 쓴다 → 퀴즈 만들기는 바로 답하게 한다 */
      thinkingConfig: { thinkingBudget: 0 },
    },
  };

  let gemini;
  let geminiText = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    gemini = await fetch(`${GEMINI_URL}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    geminiText = await gemini.text();
    clearTimeout(timer);
  } catch (e) {
    return json({ error: 'AI(Gemini)에 연결하지 못했어요', detail: String(e?.message || e) }, 502);
  }

  if (!gemini.ok) {
    return json({ error: 'AI(Gemini) 오류', status: gemini.status, detail: geminiText.slice(0, 300) }, 502);
  }

  let data;
  try {
    data = JSON.parse(geminiText);
  } catch (_) {
    return json({ error: 'AI 응답을 읽지 못했어요' }, 502);
  }

  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p?.text || '').join('') : '';
  const quiz = cleanQuiz(extractJson(text));
  if (!quiz) {
    return json({ error: 'AI가 퀴즈를 만들지 못했어요 · 다시 시도해 주세요' }, 502);
  }

  return json(quiz, 200);
});
