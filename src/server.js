import { createServer } from 'node:http';
import { ArtifactType, NotebookLMClient, SourceStatus } from 'notebooklm-kit';
import dotenv from 'dotenv';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bootstrapCredentialsWithPlaywright } from './auth-bootstrap.js';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const JOBS_DIR = path.join(process.cwd(), 'data', 'jobs');
const SERVER_VERSION = '2026-04-17-flashcard-strict-v6';

let sdk = null;
let isConnected = false;
const artifactRetryWorkers = new Map();
const initRetryWorkers = new Map();

function credentialsPath() {
  return path.join(process.cwd(), 'credentials.json');
}

function hasCredentials() {
  return Boolean(
    process.env.NOTEBOOKLM_AUTH_TOKEN ||
      process.env.NOTEBOOKLM_COOKIES ||
      (process.env.GOOGLE_EMAIL && process.env.GOOGLE_PASSWORD)
  );
}

async function loadSavedCredentials() {
  try {
    const file = await fs.readFile(credentialsPath(), 'utf-8');
    const parsed = JSON.parse(file);
    if (parsed?.authToken && parsed?.cookies) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function saveCredentials(authToken, cookies) {
  const payload = {
    authToken,
    cookies
  };
  await fs.writeFile(credentialsPath(), JSON.stringify(payload, null, 2), 'utf-8');
}

async function deleteSavedCredentials() {
  try {
    await fs.unlink(credentialsPath());
  } catch {
    // ignore missing file
  }
}

function resetSdkConnection() {
  if (sdk) {
    sdk.dispose();
    sdk = null;
  }
  isConnected = false;
}

function jobFilePath(jobId) {
  return path.join(JOBS_DIR, `${jobId}.json`);
}

async function saveJobRecord(jobId, record) {
  await fs.mkdir(JOBS_DIR, { recursive: true });
  const payload = {
    ...record,
    jobId,
    updatedAt: new Date().toISOString()
  };
  await fs.writeFile(jobFilePath(jobId), JSON.stringify(payload, null, 2), 'utf-8');
  return payload;
}

async function loadJobRecord(jobId) {
  const raw = await fs.readFile(jobFilePath(jobId), 'utf-8');
  return JSON.parse(raw);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';

    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Request body too large'));
      }
    });

    req.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}

function parseBoolean(value, fallback = false) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'string') {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseOutputs(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v).trim()).filter(Boolean);
        }
      } catch {
        // ignore and fall through to comma split
      }
    }
    return trimmed.split(',').map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function normalizeArtifactKey(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'faq' || v === 'faqs') {
    return 'faq';
  }
  if (v === 'quiz' || v === 'quizzes') {
    return 'quiz';
  }
  if (v === 'quizs') {
    return 'quiz';
  }
  if (v === 'flashcard' || v === 'flashcards') {
    return 'flashcard';
  }
  if (v === 'flash_card' || v === 'flash-card' || v === 'flash card') {
    return 'flashcard';
  }
  if (v === 'study_material' || v === 'study-material' || v === 'study' || v === 'report') {
    return 'study_material';
  }
  if (v === 'video') {
    return 'video';
  }
  if (v === 'audio') {
    return 'audio';
  }
  return '';
}

function toArtifactType(output) {
  if (output === 'quiz') {
    return ArtifactType.QUIZ;
  }
  if (output === 'flashcard') {
    return ArtifactType.FLASHCARDS;
  }
  if (output === 'study_material') {
    return ArtifactType.REPORT;
  }
  if (output === 'video') {
    return ArtifactType.VIDEO;
  }
  if (output === 'audio') {
    return ArtifactType.AUDIO;
  }
  return null;
}

function buildArtifactTitle(output, providedTitle = '', notebookTitle = '') {
  const cleaned = String(providedTitle || '').trim();
  if (cleaned) {
    if (output === 'flashcard') {
      const replaced = cleaned.replace(/\bquiz(?:zes)?\b/gi, 'Flashcards').trim();
      if (replaced) {
        return replaced;
      }
      return 'Flashcards';
    }
    if (output === 'quiz') {
      const replaced = cleaned.replace(/\bflash\s*cards?\b/gi, 'Quiz').trim();
      if (replaced) {
        return replaced;
      }
      return 'Quiz';
    }
    return cleaned;
  }

  const prefixMap = {
    quiz: 'Quiz',
    flashcard: 'Flashcards',
    study_material: 'Study Material',
    video: 'Video Overview',
    audio: 'Audio Overview'
  };
  const prefix = prefixMap[output] || 'Artifact';
  const base = String(notebookTitle || '').trim() || 'Notebook';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${base} - ${prefix} - ${stamp}`;
}

function parseMultipartContentDisposition(line) {
  const result = {};
  const parts = line.split(';').map((p) => p.trim());
  for (const part of parts) {
    const [k, raw] = part.split('=');
    if (!raw) {
      continue;
    }
    const value = raw.trim().replace(/^"|"$/g, '');
    if (k === 'name') {
      result.name = value;
    }
    if (k === 'filename') {
      result.filename = value;
    }
  }
  return result;
}

async function parseMultipartBody(req) {
  const contentType = String(req.headers['content-type'] || '');
  const boundaryMatch = contentType.match(/boundary=([^;]+)/i);
  if (!boundaryMatch) {
    throw new Error('Invalid multipart form data: missing boundary');
  }

  const boundary = `--${boundaryMatch[1]}`;
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 50 * 1024 * 1024) {
      throw new Error('Multipart payload too large');
    }
    chunks.push(buf);
  }

  const body = Buffer.concat(chunks);
  const bodyString = body.toString('binary');
  const rawParts = bodyString.split(boundary);
  const fields = {};
  let file = null;

  for (const rawPart of rawParts) {
    let part = rawPart;
    if (!part || part === '--\r\n' || part === '--') {
      continue;
    }
    if (part.startsWith('\r\n')) {
      part = part.slice(2);
    }
    if (part.endsWith('\r\n')) {
      part = part.slice(0, -2);
    }
    if (part.endsWith('--')) {
      part = part.slice(0, -2);
    }

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      continue;
    }

    const headerText = part.slice(0, headerEnd);
    let contentBinary = part.slice(headerEnd + 4);
    if (contentBinary.endsWith('\r\n')) {
      contentBinary = contentBinary.slice(0, -2);
    }

    const headerLines = headerText.split('\r\n');
    const dispositionLine = headerLines.find((l) =>
      l.toLowerCase().startsWith('content-disposition:')
    );
    if (!dispositionLine) {
      continue;
    }
    const parsedDisposition = parseMultipartContentDisposition(
      dispositionLine.replace(/^content-disposition:\s*/i, '')
    );
    const fieldName = parsedDisposition.name || '';
    if (!fieldName) {
      continue;
    }

    const contentTypeLine = headerLines.find((l) => l.toLowerCase().startsWith('content-type:'));
    const partContentType = contentTypeLine
      ? contentTypeLine.replace(/^content-type:\s*/i, '').trim()
      : '';

    const partBuffer = Buffer.from(contentBinary, 'binary');
    if (parsedDisposition.filename) {
      file = {
        fieldName,
        fileName: parsedDisposition.filename,
        contentType: partContentType || 'application/octet-stream',
        content: partBuffer
      };
    } else {
      fields[fieldName] = partBuffer.toString('utf-8');
    }
  }

  return { fields, file };
}

function normalizeSourceIds(value) {
  if (!value) {
    return [];
  }
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.map((v) => String(v)).filter(Boolean);
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.sourceIds)) {
      return value.sourceIds.map((v) => String(v)).filter(Boolean);
    }
    if (value.sourceId) {
      return [String(value.sourceId)];
    }
  }
  return [];
}

function isTransientServiceError(error) {
  const message = String(error?.message || '');
  const name = String(error?.name || '');
  if (message.includes('Service unavailable')) {
    return true;
  }
  if (message.includes('Resource exhausted')) {
    return true;
  }
  if (name === 'APIError' && /503|temporarily unavailable/i.test(message)) {
    return true;
  }
  return false;
}

function isResourceExhaustedError(error) {
  const message = String(error?.message || '');
  return message.includes('Resource exhausted');
}

async function withRetry(operation, options = {}) {
  const { retries = 3, delayMs = 1500 } = options;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const shouldRetry = isTransientServiceError(error) && attempt < retries;
      if (!shouldRetry) {
        throw error;
      }
      const sleepFor = delayMs * (attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, sleepFor));
    }
  }
  throw lastError || new Error('Operation failed');
}

async function waitForSourceIdsReady(client, notebookId, sourceIds, timeoutMs = 180000, pollMs = 2500) {
  if (!sourceIds.length) {
    return;
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    const sources = await client.sources.list(notebookId);
    const sourceMap = new Map(sources.map((s) => [s.sourceId, s]));

    const missing = sourceIds.filter((id) => !sourceMap.has(id));
    if (missing.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }

    let allReady = true;
    for (const id of sourceIds) {
      const source = sourceMap.get(id);
      const status = source?.status;
      if (status === SourceStatus.FAILED) {
        throw new Error(`Source processing failed for sourceId=${id}`);
      }
      if (status === SourceStatus.PROCESSING || status === SourceStatus.UNKNOWN || status == null) {
        allReady = false;
      }
    }

    if (allReady) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  throw new Error('Timed out waiting for source processing to complete.');
}

async function waitForArtifactReady(client, artifactId, notebookId, timeoutMs = 300000, pollMs = 3000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    const artifact = await client.artifacts.get(artifactId, notebookId);
    const state = artifact?.state;
    if (state === 2) {
      return artifact;
    }
    if (state === 3) {
      throw new Error(`Artifact generation failed: artifactId=${artifactId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for artifact readiness: artifactId=${artifactId}`);
}

async function waitForVideoArtifactReady(
  client,
  artifactId,
  notebookId,
  timeoutMs = 420000,
  pollMs = 4000
) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    const artifact = await withRetry(
      () => client.artifacts.get(artifactId, notebookId),
      { retries: 2, delayMs: 2000 }
    );
    const state = artifact?.state;
    if (state === 2) {
      return artifact;
    }
    if (state === 3) {
      throw new Error(`Artifact generation failed: artifactId=${artifactId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for artifact readiness: artifactId=${artifactId}`);
}

async function createVideoArtifactResilient(client, notebookId, prompt, sourceIds, title) {
  try {
    return await withRetry(
      () =>
        client.artifacts.video.create(notebookId, {
          title,
          instructions: prompt,
          sourceIds
        }),
      { retries: 8, delayMs: 3000 }
    );
  } catch (firstError) {
    if (!isTransientServiceError(firstError)) {
      throw firstError;
    }

    await new Promise((resolve) => setTimeout(resolve, 8000));
    return withRetry(
      () =>
        client.artifacts.create(notebookId, ArtifactType.VIDEO, {
          title,
          instructions: prompt,
          sourceIds
        }),
      { retries: 5, delayMs: 3500 }
    );
  }
}

async function createQuizArtifactResilient(client, notebookId, prompt, sourceIds, title) {
  try {
    return await withRetry(
      () =>
        client.artifacts.create(notebookId, ArtifactType.QUIZ, {
          title,
          instructions: prompt,
          sourceIds
        }),
      { retries: 4, delayMs: 2000 }
    );
  } catch (firstError) {
    if (!isResourceExhaustedError(firstError) && !isTransientServiceError(firstError)) {
      throw firstError;
    }

    const compactPrompt = `${prompt}\n\nKeep output short and lightweight.`;
    return withRetry(
      () =>
        client.artifacts.create(notebookId, ArtifactType.QUIZ, {
          title,
          instructions: compactPrompt,
          sourceIds,
          customization: {
            numberOfQuestions: 1,
            difficulty: 1
          }
        }),
      { retries: 4, delayMs: 3000 }
    );
  }
}

function buildFlashcardInstructions(prompt) {
  const raw = String(prompt || '').trim();
  const cleaned = raw
    .replace(/return\s+only\s+.*json.*$/gim, '')
    .replace(/\bjson\b/gi, '')
    .replace(/\bquiz(?:zes)?\b/gi, '')
    .trim();

  const base =
    'Create study flashcards from the provided sources. Each card must have a clear front (term/question) and back (definition/answer).';
  if (!cleaned) {
    return `${base} Create FLASHCARDS only.`;
  }
  return `${base} Focus topic: ${cleaned}\n\nCreate FLASHCARDS only.`;
}

async function createFlashcardArtifactResilient(client, notebookId, prompt, sourceIds, title) {
  const flashcardPrompt = buildFlashcardInstructions(prompt);
  try {
    return await withRetry(
      () =>
        client.artifacts.flashcard.create(notebookId, {
          title,
          instructions: flashcardPrompt,
          sourceIds,
          customization: {
            numberOfCards: 2,
            difficulty: 2
          }
        }),
      { retries: 4, delayMs: 2000 }
    );
  } catch (firstError) {
    if (!isResourceExhaustedError(firstError) && !isTransientServiceError(firstError)) {
      throw firstError;
    }

    const compactPrompt = [
      'Create FLASHCARDS only.',
      'Do not create a quiz.',
      'Return only flashcards with front and back.',
      'Keep output short and lightweight.',
      buildFlashcardInstructions(prompt)
    ].join('\n\n');

    return await withRetry(
      () =>
        client.artifacts.flashcard.create(notebookId, {
          title,
          instructions: compactPrompt,
          sourceIds,
          customization: {
            numberOfCards: 1,
            difficulty: 1
          }
        }),
      { retries: 4, delayMs: 3000 }
    );
  }
}

function isQuizLikePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  if (payload.type === ArtifactType.QUIZ) {
    return true;
  }
  if (Array.isArray(payload.questions) && payload.questions.length > 0) {
    return true;
  }
  if (typeof payload.totalQuestions === 'number' && payload.totalQuestions > 0) {
    return true;
  }
  if (payload.quizData) {
    return true;
  }
  return false;
}

function isFlashcardLikePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return false;
  }
  if (Array.isArray(payload.flashcards) && payload.flashcards.length > 0) {
    return true;
  }
  if (Array.isArray(payload.cards) && payload.cards.length > 0) {
    return true;
  }
  if (typeof payload.csv === 'string' && payload.csv.includes(',')) {
    return true;
  }
  if (payload.flashcardData) {
    return true;
  }
  return false;
}

async function classifyArtifact(client, notebookId, artifactId) {
  if (!artifactId) {
    return { kind: 'unknown', details: null };
  }

  const details = await withRetry(() => client.artifacts.get(artifactId, notebookId), {
    retries: 2,
    delayMs: 1200
  });

  const title = String(details?.title || '').toLowerCase();
  const titleLooksQuiz = /\bquiz(?:zes)?\b/.test(title);
  const titleLooksFlashcard = /\bflash\s*cards?\b/.test(title);

  if (details?.type === ArtifactType.QUIZ || isQuizLikePayload(details) || titleLooksQuiz) {
    return { kind: 'quiz', details };
  }

  if (isFlashcardLikePayload(details) || titleLooksFlashcard) {
    return { kind: 'flashcard', details };
  }

  if (details?.type === ArtifactType.FLASHCARDS && !titleLooksQuiz) {
    return { kind: 'flashcard', details };
  }

  return { kind: 'unknown', details };
}

async function deleteArtifactQuietly(client, artifactId, notebookId) {
  if (!artifactId) {
    return;
  }
  try {
    await client.artifacts.delete(artifactId, notebookId);
  } catch {
    // best-effort cleanup only
  }
}

function parseFlashcardsFromText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return [];
  }

  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .map((item) => {
          if (!item || typeof item !== 'object') {
            return null;
          }
          const front = String(item.front ?? item.question ?? '').trim();
          const back = String(item.back ?? item.answer ?? '').trim();
          if (!front || !back) {
            return null;
          }
          return { front, back };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const direct = tryParse(text);
  if (direct.length) {
    return direct;
  }

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    const fromFence = tryParse(fenced[1].trim());
    if (fromFence.length) {
      return fromFence;
    }
  }

  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    const slice = text.slice(firstBracket, lastBracket + 1);
    const fromSlice = tryParse(slice);
    if (fromSlice.length) {
      return fromSlice;
    }
  }

  return [];
}

async function generateFlashcardsFallback(client, notebookId, prompt, sourceIds, desiredCount = 8) {
  const fallbackPrompt = [
    `Create ${desiredCount} study flashcards from the sources.`,
    "Return ONLY a valid JSON array of objects with keys 'front' and 'back'.",
    'Do not return markdown.',
    String(prompt || '').trim()
  ]
    .filter(Boolean)
    .join('\n\n');

  const chat = await withRetry(
    () =>
      client.generation.chat(notebookId, fallbackPrompt, {
        sourceIds: sourceIds && sourceIds.length ? sourceIds : undefined
      }),
    { retries: 2, delayMs: 1200 }
  );

  const flashcards = parseFlashcardsFromText(chat?.text || '');
  if (!flashcards.length) {
    throw new Error('Flashcard fallback parsing failed.');
  }

  return {
    output: 'flashcard',
    type: 'chat_flashcards',
    flashcards,
    text: chat?.text || '',
    citations: chat?.citations || [],
    conversationId: chat?.conversationId || null
  };
}

async function verifyOrRegenerateFlashcardArtifact(
  client,
  notebookId,
  artifact,
  _prompt,
  _sourceIds,
  _title
) {
  const artifactId = artifact?.artifactId;
  if (!artifactId) {
    return artifact;
  }

  const check = await classifyArtifact(client, notebookId, artifactId);
  if (check.kind === 'flashcard') {
    return artifact;
  }

  await deleteArtifactQuietly(client, artifactId, notebookId);

  const error = new Error(
    check.kind === 'quiz'
      ? 'NotebookLM returned a quiz for a flashcard request.'
      : 'NotebookLM returned an unknown artifact type for a flashcard request.'
  );
  error.name = 'NotebookLMFlashcardMismatchError';
  error.details = check.details || null;
  throw error;
}

async function normalizeFlashcardArtifactTitle(client, artifactId, desiredTitle, notebookId) {
  if (!artifactId) {
    return null;
  }

  const details = await withRetry(() => client.artifacts.get(artifactId, notebookId), {
    retries: 2,
    delayMs: 1000
  });
  const currentTitle = String(details?.title || '').trim();
  const quizLikeTitle = /\bquiz(?:zes)?\b/i.test(currentTitle);
  if (!quizLikeTitle) {
    return details;
  }

  const nextTitle = String(desiredTitle || '').trim() || `Flashcards ${new Date().toISOString()}`;
  await withRetry(() => client.artifacts.rename(artifactId, nextTitle), {
    retries: 2,
    delayMs: 1000
  });

  return withRetry(() => client.artifacts.get(artifactId, notebookId), {
    retries: 2,
    delayMs: 1000
  });
}

async function makeNotebookPublic(client, notebookId) {
  try {
    const shared = await withRetry(() =>
      client.notebooks.share(notebookId, {
        accessType: 1
      })
    );
    return shared?.shareUrl || null;
  } catch {
    try {
      const shared = await withRetry(() =>
        client.artifacts.share(notebookId, {
          accessType: 1
        })
      );
      return shared?.shareUrl || null;
    } catch {
      return null;
    }
  }
}

async function maybeSendWebhook(url, payload) {
  if (!url) {
    return { sent: false };
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return {
      sent: true,
      status: response.status,
      ok: response.ok
    };
  } catch (error) {
    return {
      sent: false,
      error: String(error?.message || error)
    };
  }
}

async function addSourcesFromInitBody(client, notebookId, body) {
  let sourceIds = [];
  if (body.source && typeof body.source === 'object') {
    const source = body.source;
    const sourceType = String(source.type || '').toLowerCase().trim();
    if (sourceType === 'text') {
      const text = String(source.text || source.sourceText || '').trim();
      const title = String(source.title || source.sourceTitle || 'Source text');
      if (!text) {
        throw new Error('source text is empty');
      }
      const added = await withRetry(() =>
        client.sources.add.text(notebookId, {
          title,
          content: text
        })
      );
      sourceIds = normalizeSourceIds(added);
    } else if (sourceType === 'url') {
      const url = String(source.url || source.sourceUrl || '').trim();
      const title = source.title ? String(source.title) : undefined;
      if (!url) {
        throw new Error('source url is empty');
      }
      const added = await withRetry(() =>
        client.sources.add.url(notebookId, {
          url,
          title
        })
      );
      sourceIds = normalizeSourceIds(added);
    } else if (sourceType === 'file') {
      const fileName = String(source.fileName || 'source-file');
      const mimeType = source.mimeType ? String(source.mimeType) : undefined;
      const base64 = String(source.fileContentBase64 || '').trim();
      if (!base64) {
        throw new Error('file source requires fileContentBase64 or filePath');
      }
      const added = await withRetry(() =>
        client.sources.add.file(notebookId, {
          content: Buffer.from(base64, 'base64'),
          fileName,
          mimeType
        })
      );
      sourceIds = normalizeSourceIds(added);
    }
  }

  if (sourceIds.length && parseBoolean(body.waitForSourceReady, true)) {
    await waitForSourceIdsReady(
      client,
      notebookId,
      sourceIds,
      parseNumber(body.sourceTimeoutMs, 180000),
      parseNumber(body.pollMs, 2500)
    );
  }

  return sourceIds;
}

async function prepareOutputsForNotebook(client, notebookId, body, sourceIds) {
  const prompt =
    (typeof body.prompt === 'string' && body.prompt.trim()) ||
    'Create a high-quality output from notebook sources.';
  const requestedOutputsRaw = parseOutputs(body.outputs || body.type || body.output || '');
  const normalizedOutputs = Array.from(
    new Set(requestedOutputsRaw.map(normalizeArtifactKey).filter(Boolean))
  );

  if (normalizedOutputs.includes('quiz') && normalizedOutputs.includes('flashcard')) {
    throw new Error('Request either quiz or flashcard, not both in the same call.');
  }

  if (!normalizedOutputs.length) {
    return [];
  }

  const waitForReady = parseBoolean(body.waitForArtifactsOnInit, false);
  const artifactTimeoutMs = parseNumber(body.artifactTimeoutMs, 300000);
  const pollMs = parseNumber(body.pollMs, 2500);
  const notebookTitleForArtifacts =
    (typeof body.notebookTitle === 'string' && body.notebookTitle.trim()) || '';
  const artifactTitle = buildArtifactTitle(
    normalizedOutputs.length === 1 ? normalizedOutputs[0] : 'study_material',
    body.artifactTitle || body.title,
    notebookTitleForArtifacts
  );

  const outputs = [];
  for (const output of normalizedOutputs) {
    if (output === 'faq') {
      const faqPrompt = `${prompt}\n\nReturn FAQs in JSON array format with fields: question, answer.`;
      const faq = await withRetry(() =>
        client.generation.chat(notebookId, faqPrompt, {
          sourceIds: sourceIds.length ? sourceIds : undefined
        })
      );
      outputs.push({
        output: 'faq',
        type: 'chat',
        text: faq?.text || '',
        citations: faq?.citations || [],
        conversationId: faq?.conversationId || null
      });
      continue;
    }

    let finalSourceIds = sourceIds;
    if (output === 'video' && finalSourceIds.length === 0) {
      const notebookSources = await client.sources.list(notebookId);
      finalSourceIds = notebookSources.map((s) => s.sourceId).filter(Boolean);
      if (finalSourceIds.length === 0) {
        throw new Error('video generation requires at least one source');
      }
    }

    let artifact;
    if (output === 'video') {
      artifact = await createVideoArtifactResilient(
        client,
        notebookId,
        prompt,
        finalSourceIds.length ? finalSourceIds : undefined,
        buildArtifactTitle('video', body.artifactTitle || body.title, notebookTitleForArtifacts)
      );
    } else if (output === 'quiz') {
      artifact = await createQuizArtifactResilient(
        client,
        notebookId,
        prompt,
        finalSourceIds.length ? finalSourceIds : undefined,
        buildArtifactTitle('quiz', body.artifactTitle || body.title, notebookTitleForArtifacts)
      );
    } else if (output === 'flashcard') {
      artifact = await createFlashcardArtifactResilient(
        client,
        notebookId,
        prompt,
        finalSourceIds.length ? finalSourceIds : undefined,
        buildArtifactTitle('flashcard', body.artifactTitle || body.title, notebookTitleForArtifacts)
      );
    } else if (output === 'audio') {
      artifact = await withRetry(() =>
        client.artifacts.create(notebookId, ArtifactType.AUDIO, {
          title: buildArtifactTitle('audio', body.artifactTitle || body.title, notebookTitleForArtifacts),
          instructions: prompt,
          sourceIds: finalSourceIds.length ? finalSourceIds : undefined
        })
      );
    } else if (output === 'study_material') {
      artifact = await withRetry(() =>
        client.artifacts.report.create(notebookId, {
          title: buildArtifactTitle(
            'study_material',
            body.artifactTitle || body.title,
            notebookTitleForArtifacts
          ),
          instructions: prompt,
          sourceIds: finalSourceIds.length ? finalSourceIds : undefined
        })
      );
    } else {
      artifact = await withRetry(() =>
        client.artifacts.create(notebookId, toArtifactType(output), {
          title: artifactTitle,
          instructions: prompt,
          sourceIds: finalSourceIds.length ? finalSourceIds : undefined
        })
      );
    }

    const item = { output, artifactId: artifact.artifactId, state: artifact.state };
    if (waitForReady) {
      item.artifact =
        output === 'video'
          ? await waitForVideoArtifactReady(
              client,
              artifact.artifactId,
              notebookId,
              Math.max(artifactTimeoutMs, 420000),
              Math.max(pollMs, 4000)
            )
          : await waitForArtifactReady(client, artifact.artifactId, notebookId, artifactTimeoutMs, pollMs);
    }
    if (output === 'flashcard') {
      const checked = await verifyOrRegenerateFlashcardArtifact(
        client,
        notebookId,
        item.artifact || artifact,
        prompt,
        finalSourceIds.length ? finalSourceIds : undefined,
        buildArtifactTitle('flashcard', body.artifactTitle || body.title, notebookTitleForArtifacts)
      );
      item.artifactId = checked.artifactId;
      item.state = checked.state;
      if (waitForReady && (!item.artifact || item.artifact.artifactId !== checked.artifactId)) {
        item.artifact = await waitForArtifactReady(
          client,
          checked.artifactId,
          notebookId,
          artifactTimeoutMs,
          pollMs
        );
      }
    }
    outputs.push(item);
  }
  return outputs;
}

function queueInitNotebookRetryJob(params) {
  const { jobId } = params;
  if (!jobId || initRetryWorkers.has(jobId)) {
    return;
  }

  const worker = (async () => {
    const { body, maxAttempts = 8, intervalMs = 20000 } = params;
    const notebookTitle =
      (typeof body.notebookTitle === 'string' && body.notebookTitle.trim()) ||
      `Notebook Workflow ${new Date().toISOString()}`;
    const makePublic = parseBoolean(body.makePublic, true);
    const webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await saveJobRecord(jobId, {
          status: 'queued_retry',
          operation: 'notebook_init',
          retry: { attempt, maxAttempts },
          notebookTitle
        });

        const client = await ensureConnected();
        const notebook = await withRetry(
          () => client.notebooks.create({ title: notebookTitle }),
          { retries: 4, delayMs: 3000 }
        );
        const notebookId = notebook.projectId;
        const sourceIds = await addSourcesFromInitBody(client, notebookId, body);
        const publicUrl = makePublic ? await makeNotebookPublic(client, notebookId) : null;

        const payload = {
          ok: true,
          data: {
            notebookId,
            createdNotebook: true,
            initMode: 'created_new_after_retry',
            notebookTitle,
            sourceIds,
            publicUrl
          },
          jobId
        };

        await saveJobRecord(jobId, {
          status: 'completed',
          operation: 'notebook_init',
          ...payload.data
        });
        await maybeSendWebhook(webhookUrl, payload);
        return;
      } catch (error) {
        const transient = isTransientServiceError(error);
        const hasNext = attempt < maxAttempts;
        if (!transient || !hasNext) {
          await saveJobRecord(jobId, {
            status: 'failed',
            operation: 'notebook_init',
            error: String(error?.message || error),
            retry: { attempt, maxAttempts }
          });
          await maybeSendWebhook(webhookUrl, {
            ok: false,
            error: {
              code: transient ? 'INIT_RETRY_EXHAUSTED' : 'INIT_RETRY_NON_TRANSIENT',
              message: String(error?.message || error)
            },
            data: { jobId, operation: 'notebook_init' }
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  })()
    .catch(async (error) => {
      try {
        await saveJobRecord(jobId, {
          status: 'failed',
          operation: 'notebook_init',
          error: String(error?.message || error)
        });
      } catch {
        // ignore
      }
    })
    .finally(() => {
      initRetryWorkers.delete(jobId);
    });

  initRetryWorkers.set(jobId, worker);
}

function queueVideoRetryJob(params) {
  const { jobId } = params;
  if (!jobId || artifactRetryWorkers.has(jobId)) {
    return;
  }

  const worker = (async () => {
    const {
      notebookId,
      prompt,
      sourceIds,
      waitForReady = true,
      timeoutMs = 420000,
      pollMs = 4000,
      maxAttempts = 8,
      intervalMs = 20000,
      makePublic = true,
      webhookUrl = ''
    } = params;

    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await saveJobRecord(jobId, {
          status: 'queued_retry',
          notebookId,
          output: 'video',
          retry: { attempt, maxAttempts }
        });

        const client = await ensureConnected();
        const artifact = await createVideoArtifactResilient(
          client,
          notebookId,
          prompt,
          sourceIds,
          buildArtifactTitle('video', params.artifactTitle, params.notebookTitle)
        );
        const finalArtifact = waitForReady
          ? await waitForVideoArtifactReady(client, artifact.artifactId, notebookId, timeoutMs, pollMs)
          : artifact;

        let publicUrl = null;
        if (makePublic) {
          publicUrl = await makeNotebookPublic(client, notebookId);
        }

        let artifactLink = null;
        try {
          const details = await client.artifacts.get(artifact.artifactId, notebookId);
          artifactLink = details?.videoData || null;
        } catch {
          // ignore
        }

        const payload = {
          ok: true,
          data: {
            jobId,
            notebookId,
            output: 'video',
            generated: {
              output: 'video',
              artifactId: artifact.artifactId,
              state: finalArtifact?.state,
              artifact: finalArtifact,
              artifactLink
            },
            publicUrl
          }
        };

        await saveJobRecord(jobId, {
          status: 'completed',
          notebookId,
          output: 'video',
          artifactId: artifact.artifactId,
          publicUrl,
          generated: payload.data.generated
        });

        await maybeSendWebhook(webhookUrl, payload);
        return;
      } catch (error) {
        lastError = String(error?.message || error);
        const transient = isTransientServiceError(error);
        const hasNext = attempt < maxAttempts;

        if (!transient || !hasNext) {
          await saveJobRecord(jobId, {
            status: 'failed',
            notebookId,
            output: 'video',
            error: lastError,
            retry: { attempt, maxAttempts }
          });
          await maybeSendWebhook(webhookUrl, {
            ok: false,
            error: {
              code: transient ? 'VIDEO_RETRY_EXHAUSTED' : 'VIDEO_RETRY_NON_TRANSIENT',
              message: lastError
            },
            data: { jobId, notebookId, output: 'video' }
          });
          return;
        }

        await saveJobRecord(jobId, {
          status: 'queued_retry',
          notebookId,
          output: 'video',
          error: lastError,
          retry: { attempt, maxAttempts }
        });
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  })()
    .catch(async (error) => {
      try {
        await saveJobRecord(jobId, {
          status: 'failed',
          output: 'video',
          error: String(error?.message || error)
        });
      } catch {
        // ignore
      }
    })
    .finally(() => {
      artifactRetryWorkers.delete(jobId);
    });

  artifactRetryWorkers.set(jobId, worker);
}

function queueQuizRetryJob(params) {
  const { jobId } = params;
  if (!jobId || artifactRetryWorkers.has(jobId)) {
    return;
  }

  const worker = (async () => {
    const {
      notebookId,
      prompt,
      sourceIds,
      waitForReady = true,
      timeoutMs = 300000,
      pollMs = 2500,
      maxAttempts = 6,
      intervalMs = 15000,
      makePublic = true,
      webhookUrl = ''
    } = params;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await saveJobRecord(jobId, {
          status: 'queued_retry',
          notebookId,
          output: 'quiz',
          retry: { attempt, maxAttempts }
        });

        const client = await ensureConnected();
        const artifact = await createQuizArtifactResilient(
          client,
          notebookId,
          prompt,
          sourceIds,
          buildArtifactTitle('quiz', params.artifactTitle, params.notebookTitle)
        );
        const finalArtifact = waitForReady
          ? await waitForArtifactReady(client, artifact.artifactId, notebookId, timeoutMs, pollMs)
          : artifact;

        let publicUrl = null;
        if (makePublic) {
          publicUrl = await makeNotebookPublic(client, notebookId);
        }

        const payload = {
          ok: true,
          data: {
            jobId,
            notebookId,
            output: 'quiz',
            generated: {
              output: 'quiz',
              artifactId: artifact.artifactId,
              state: finalArtifact?.state,
              artifact: finalArtifact
            },
            publicUrl
          }
        };

        await saveJobRecord(jobId, {
          status: 'completed',
          notebookId,
          output: 'quiz',
          artifactId: artifact.artifactId,
          publicUrl,
          generated: payload.data.generated
        });
        await maybeSendWebhook(webhookUrl, payload);
        return;
      } catch (error) {
        const transient = isTransientServiceError(error);
        const hasNext = attempt < maxAttempts;
        if (!transient || !hasNext) {
          await saveJobRecord(jobId, {
            status: 'failed',
            notebookId,
            output: 'quiz',
            error: String(error?.message || error),
            retry: { attempt, maxAttempts }
          });
          await maybeSendWebhook(webhookUrl, {
            ok: false,
            error: {
              code: transient ? 'QUIZ_RETRY_EXHAUSTED' : 'QUIZ_RETRY_NON_TRANSIENT',
              message: String(error?.message || error)
            },
            data: { jobId, notebookId, output: 'quiz' }
          });
          return;
        }

        await saveJobRecord(jobId, {
          status: 'queued_retry',
          notebookId,
          output: 'quiz',
          error: String(error?.message || error),
          retry: { attempt, maxAttempts }
        });
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    }
  })()
    .catch(async (error) => {
      try {
        await saveJobRecord(jobId, {
          status: 'failed',
          output: 'quiz',
          error: String(error?.message || error)
        });
      } catch {
        // ignore
      }
    })
    .finally(() => {
      artifactRetryWorkers.delete(jobId);
    });

  artifactRetryWorkers.set(jobId, worker);
}

function mapAuthError(error) {
  const message = String(error?.message || '');
  const stack = String(error?.stack || '');
  const combined = `${message}\n${stack}`;

  if (error?.name === 'NotebookLMFlashcardMismatchError') {
    return {
      statusCode: 409,
      code: 'FLASHCARD_MAPPED_TO_QUIZ',
      message:
        'Flashcard was requested, but NotebookLM returned a different artifact type.'
    };
  }

  if (
    combined.includes("waiting for locator('input[type=\"password\"]')") ||
    combined.includes('waiting for locator(\'input[type="password"]\')')
  ) {
    return {
      statusCode: 401,
      code: 'GOOGLE_LOGIN_TIMEOUT',
      message:
        'Google login step timed out while waiting for password input. Avoid GOOGLE_EMAIL/GOOGLE_PASSWORD flow and call POST /auth/set-credentials with authToken + cookies (or set NOTEBOOKLM_AUTH_TOKEN/NOTEBOOKLM_COOKIES in .env).'
    };
  }

  if (combined.includes('No credentials available')) {
    return {
      statusCode: 401,
      code: 'MISSING_CREDENTIALS',
      message:
        'No NotebookLM credentials found. Set NOTEBOOKLM_AUTH_TOKEN or NOTEBOOKLM_COOKIES (recommended), or GOOGLE_EMAIL and GOOGLE_PASSWORD in .env.'
    };
  }

  if (error?.name === 'TimeoutError') {
    return {
      statusCode: 504,
      code: 'AUTH_TIMEOUT',
      message: 'NotebookLM authentication timed out.'
    };
  }

  if (message.includes('Timed out waiting for NotebookLM page')) {
    return {
      statusCode: 504,
      code: 'BOOTSTRAP_TIMEOUT',
      message:
        'Playwright bootstrap timed out waiting for NotebookLM login completion. Complete login in opened browser window and retry.'
    };
  }

  if (message.includes('This browser or app may not be secure')) {
    return {
      statusCode: 401,
      code: 'GOOGLE_BLOCKED_AUTOMATION',
      message:
        'Google blocked automated sign-in. Call /auth/bootstrap-playwright with mode=manual and complete login in the opened Chrome window, or use /auth/set-credentials with authToken + cookies.'
    };
  }

  if (message.includes('Execution context was destroyed')) {
    return {
      statusCode: 503,
      code: 'BOOTSTRAP_NAVIGATION_RACE',
      message:
        'Login page was still navigating while extracting auth state. Retry bootstrap and wait for NotebookLM home to fully settle before returning to terminal.'
    };
  }

  if (message.includes('SAPISID not found')) {
    const hasOnlyNid = message.includes('Cookie names: NID');
    return {
      statusCode: 401,
      code: 'MISSING_SAPISID_COOKIE',
      message: hasOnlyNid
        ? 'Google login did not complete in the Playwright window (only NID cookie present). In manual mode, sign in fully in that exact window until NotebookLM home loads with your account avatar, then retry.'
        : 'Google session cookies are incomplete (SAPISID missing). In manual mode, finish full Google login in the same opened Chrome window and wait until NotebookLM home is visible, then retry.'
    };
  }

  if (message.includes('source text is empty') || message.includes('source url is empty')) {
    return {
      statusCode: 400,
      code: 'INVALID_SOURCE_INPUT',
      message: 'Source input is invalid. Provide non-empty source text, url, or file content.'
    };
  }

  if (message.includes('file source requires fileContentBase64 or filePath')) {
    return {
      statusCode: 400,
      code: 'MISSING_FILE_CONTENT',
      message: 'File source requires fileContentBase64 or filePath.'
    };
  }

  if (message.includes('Timed out waiting for source processing')) {
    return {
      statusCode: 504,
      code: 'SOURCE_PROCESSING_TIMEOUT',
      message: 'Timed out waiting for source processing to complete.'
    };
  }

  if (message.includes('Timed out waiting for artifact readiness')) {
    return {
      statusCode: 504,
      code: 'ARTIFACT_TIMEOUT',
      message: 'Timed out waiting for artifact generation.'
    };
  }

  if (message.includes('video generation requires at least one source')) {
    return {
      statusCode: 400,
      code: 'VIDEO_REQUIRES_SOURCE',
      message: 'Video generation requires at least one source in the notebook.'
    };
  }

  if (message.includes('Request either quiz or flashcard, not both in the same call.')) {
    return {
      statusCode: 400,
      code: 'CONFLICTING_OUTPUTS',
      message: 'Request either quiz or flashcard, not both in the same call.'
    };
  }

  if (
    message.includes('NotebookLM returned a quiz for a flashcard request.') ||
    message.includes('NotebookLM returned an unknown artifact type for a flashcard request.')
  ) {
    return {
      statusCode: 409,
      code: 'FLASHCARD_TYPE_MISMATCH',
      message:
        'NotebookLM finalized this request as a quiz instead of flashcards. Retry, or use FAQ/quiz endpoint for this notebook/session.'
    };
  }

  if (message.includes('Service unavailable')) {
    return {
      statusCode: 503,
      code: 'NOTEBOOKLM_TEMPORARY_UNAVAILABLE',
      message: 'NotebookLM is temporarily unavailable. Retry the request after a short delay.'
    };
  }

  if (message.includes('Resource exhausted')) {
    return {
      statusCode: 429,
      code: 'NOTEBOOKLM_RESOURCE_EXHAUSTED',
      message:
        'NotebookLM is currently resource-exhausted (quota/load). Retry after a short delay, or generate lighter output.'
    };
  }

  if (message.includes('Authentication failed (401)')) {
    return {
      statusCode: 401,
      code: 'AUTHENTICATION_FAILED',
      message:
        'Authentication failed (401). If you changed account, clear saved credentials or call /auth/connect with {"forceReauth":true}.'
    };
  }

  return {
    statusCode: 500,
    code: 'AUTH_FAILED',
    message: message || 'NotebookLM authentication failed.'
  };
}

function errorPayload(error, mapped) {
  return {
    ...mapped,
    details: String(error?.message || ''),
    name: String(error?.name || 'Error')
  };
}

async function ensureConnected() {
  const savedCredentials = await loadSavedCredentials();
  const hasAnyCredentials = hasCredentials() || Boolean(savedCredentials);

  if (!hasAnyCredentials) {
    const missing = new Error(
      'No NotebookLM credentials found. Configure .env with NOTEBOOKLM_AUTH_TOKEN/NOTEBOOKLM_COOKIES or GOOGLE_EMAIL/GOOGLE_PASSWORD.'
    );
    missing.name = 'MissingCredentialsError';
    throw missing;
  }

  if (!sdk) {
    sdk = new NotebookLMClient({});
  }

  if (!isConnected) {
    await sdk.connect();
    isConnected = true;
  }

  return sdk;
}

async function handleRequest(req, res) {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  if (method === 'GET' && path === '/health') {
    const savedCredentials = await loadSavedCredentials();
    sendJson(res, 200, {
      ok: true,
      version: SERVER_VERSION,
      connected: isConnected,
      hasCredentials: hasCredentials(),
      hasSavedCredentials: Boolean(savedCredentials)
    });
    return;
  }

  if (method === 'POST' && path === '/auth/connect') {
    let previousForceReauth;
    let forceReauth = false;
    try {
      const body = await parseJsonBody(req);
      forceReauth = parseBoolean(body.forceReauth, false);
      const bootstrapOnTimeout = parseBoolean(body.bootstrapOnTimeout, true);
      const bootstrapMode =
        body.bootstrapMode === 'auto' || body.bootstrapMode === 'manual'
          ? body.bootstrapMode
          : 'manual';
      const bootstrapHeadless = parseBoolean(body.bootstrapHeadless, false);
      const bootstrapTimeoutMs = parseNumber(body.bootstrapTimeoutMs, 300000);

      if (forceReauth) {
        await deleteSavedCredentials();
        resetSdkConnection();
      }

      previousForceReauth = process.env.FORCE_REAUTH;
      if (forceReauth) {
        process.env.FORCE_REAUTH = 'true';
      }

      try {
        await ensureConnected();
      } catch (error) {
        const timeoutInPasswordStep =
          String(error?.message || '').includes("waiting for locator('input[type=\"password\"]')") ||
          String(error?.stack || '').includes("waiting for locator('input[type=\"password\"]')");

        if (forceReauth && bootstrapOnTimeout && timeoutInPasswordStep) {
          await bootstrapCredentialsWithPlaywright({
            mode: bootstrapMode,
            email: process.env.GOOGLE_EMAIL || '',
            password: process.env.GOOGLE_PASSWORD || '',
            headless: bootstrapHeadless,
            timeoutMs: bootstrapTimeoutMs
          });
          resetSdkConnection();
          process.env.FORCE_REAUTH = 'false';
          await ensureConnected();
        } else {
          throw error;
        }
      }
      sendJson(res, 200, { ok: true, connected: true });
    } catch (error) {
      if (String(error?.message || '').includes('Authentication failed (401)')) {
        resetSdkConnection();
      }
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    } finally {
      if (forceReauth) {
        process.env.FORCE_REAUTH = previousForceReauth;
      }
    }
    return;
  }

  if (method === 'GET' && path === '/auth/status') {
    const savedCredentials = await loadSavedCredentials();
    sendJson(res, 200, {
      ok: true,
      connected: isConnected,
      auth: {
        envToken: Boolean(process.env.NOTEBOOKLM_AUTH_TOKEN),
        envCookies: Boolean(process.env.NOTEBOOKLM_COOKIES),
        envGoogleEmailPassword: Boolean(process.env.GOOGLE_EMAIL && process.env.GOOGLE_PASSWORD),
        savedCredentials: Boolean(savedCredentials)
      }
    });
    return;
  }

  if (method === 'POST' && path === '/auth/set-credentials') {
    try {
      const body = await parseJsonBody(req);
      const authToken = typeof body.authToken === 'string' ? body.authToken.trim() : '';
      const cookies = typeof body.cookies === 'string' ? body.cookies.trim() : '';

      if (!authToken || !cookies) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'authToken and cookies are required'
          }
        });
        return;
      }

      await saveCredentials(authToken, cookies);
      if (sdk) {
        sdk.dispose();
        sdk = null;
      }
      isConnected = false;

      await ensureConnected();
      sendJson(res, 200, {
        ok: true,
        connected: true,
        message: 'Credentials saved to credentials.json and connection established.'
      });
    } catch (error) {
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    }
    return;
  }

  if (method === 'POST' && path === '/auth/bootstrap-playwright') {
    try {
      const body = await parseJsonBody(req);
      const mode = body.mode === 'auto' ? 'auto' : 'manual';
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const headless = Boolean(body.headless);
      const timeoutMs = Number(body.timeoutMs || 240000);

      if (mode === 'auto' && (!email || !password)) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'email and password are required when mode=auto'
          }
        });
        return;
      }

      const result = await bootstrapCredentialsWithPlaywright({
        mode,
        email,
        password,
        headless,
        timeoutMs
      });

      if (sdk) {
        sdk.dispose();
        sdk = null;
      }
      isConnected = false;
      await ensureConnected();

      sendJson(res, 200, {
        ok: true,
        connected: true,
        bootstrap: result
      });
    } catch (error) {
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    }
    return;
  }

  if (method === 'POST' && path === '/auth/disconnect') {
    if (sdk) {
      sdk.dispose();
      sdk = null;
    }
    isConnected = false;
    sendJson(res, 200, { ok: true, connected: false });
    return;
  }

  if (method === 'POST' && path === '/auth/clear-credentials') {
    await deleteSavedCredentials();
    if (sdk) {
      sdk.dispose();
      sdk = null;
    }
    isConnected = false;
    sendJson(res, 200, {
      ok: true,
      connected: false,
      message: 'Saved credentials cleared.'
    });
    return;
  }

  if (method === 'POST' && path === '/content/generate') {
    let jobId = '';
    try {
      const client = await ensureConnected();
      const contentType = String(req.headers['content-type'] || '');
      jobId = randomUUID();

      let payload = {};
      let uploadedFile = null;
      if (contentType.includes('multipart/form-data')) {
        const parsed = await parseMultipartBody(req);
        payload = parsed.fields;
        uploadedFile = parsed.file;
      } else if (contentType.includes('application/json')) {
        payload = await parseJsonBody(req);
      } else {
        sendJson(res, 415, {
          ok: false,
          error: {
            code: 'UNSUPPORTED_CONTENT_TYPE',
            message: 'Use application/json or multipart/form-data'
          }
        });
        return;
      }

      const requestedNotebookId =
        typeof payload.notebookId === 'string' ? payload.notebookId.trim() : '';
      const notebookTitle =
        (typeof payload.notebookTitle === 'string' && payload.notebookTitle.trim()) ||
        `Notebook API ${new Date().toISOString()}`;
      const prompt =
        (typeof payload.prompt === 'string' && payload.prompt.trim()) ||
        'Generate high-quality learning materials from the provided source.';
      const waitForSourceReady = parseBoolean(payload.waitForSourceReady, true);
      const waitForArtifacts = parseBoolean(payload.waitForArtifacts, false);
      const sourceTimeoutMs = parseNumber(payload.sourceTimeoutMs, 180000);
      const artifactTimeoutMs = parseNumber(payload.artifactTimeoutMs, 300000);
      const pollMs = parseNumber(payload.pollMs, 2500);

      const initialJob = await saveJobRecord(jobId, {
        status: 'started',
        createdAt: new Date().toISOString(),
        payloadSummary: {
          hasNotebookId: Boolean(requestedNotebookId),
          notebookTitle,
          outputs: parseOutputs(payload.outputs),
          sourceMode: uploadedFile ? 'file' : 'json'
        }
      });

      let notebookId = requestedNotebookId;
      let createdNotebook = false;
      if (!notebookId) {
        const notebook = await withRetry(() => client.notebooks.create({ title: notebookTitle }));
        notebookId = notebook.projectId;
        createdNotebook = true;
      }

      let sourceIds = [];
      if (uploadedFile) {
        const addResult = await withRetry(() =>
          client.sources.add.file(notebookId, {
            content: uploadedFile.content,
            fileName: uploadedFile.fileName,
            mimeType: uploadedFile.contentType || undefined
          })
        );
        sourceIds = normalizeSourceIds(addResult);
      } else {
        const source = payload.source && typeof payload.source === 'object' ? payload.source : payload;
        const sourceType =
          (typeof source.type === 'string' && source.type.trim().toLowerCase()) ||
          (typeof payload.sourceType === 'string' && payload.sourceType.trim().toLowerCase()) ||
          '';

        if (sourceType === 'text' || source.sourceText || source.text) {
          const text = source.sourceText || source.text || '';
          const title = source.sourceTitle || source.title || 'Source text';
          if (!String(text).trim()) {
            throw new Error('source text is empty');
          }
          const addResult = await withRetry(() =>
            client.sources.add.text(notebookId, {
              title: String(title),
              content: String(text)
            })
          );
          sourceIds = normalizeSourceIds(addResult);
        } else if (sourceType === 'url' || source.sourceUrl || source.url) {
          const url = String(source.sourceUrl || source.url || '').trim();
          const title =
            typeof source.sourceTitle === 'string' ? source.sourceTitle : source.title || undefined;
          if (!url) {
            throw new Error('source url is empty');
          }
          const addResult = await withRetry(() =>
            client.sources.add.url(notebookId, {
              url,
              title: title ? String(title) : undefined
            })
          );
          sourceIds = normalizeSourceIds(addResult);
        } else if (sourceType === 'file') {
          const fileName = String(source.fileName || 'source-file');
          const mimeType = source.mimeType ? String(source.mimeType) : undefined;
          const base64 = String(source.fileContentBase64 || '').trim();
          const filePath = String(source.filePath || '').trim();
          let content = null;

          if (base64) {
            content = Buffer.from(base64, 'base64');
          } else if (filePath) {
            content = await fs.readFile(filePath);
          }

          if (!content) {
            throw new Error('file source requires fileContentBase64 or filePath');
          }

          const addResult = await withRetry(() =>
            client.sources.add.file(notebookId, {
              content,
              fileName,
              mimeType
            })
          );
          sourceIds = normalizeSourceIds(addResult);
        }
      }

      if (waitForSourceReady && sourceIds.length > 0) {
        await waitForSourceIdsReady(client, notebookId, sourceIds, sourceTimeoutMs, pollMs);
      }

      const requestedOutputsRaw = parseOutputs(payload.outputs);
      const normalizedOutputs = Array.from(
        new Set(requestedOutputsRaw.map(normalizeArtifactKey).filter(Boolean))
      );

      if (normalizedOutputs.includes('quiz') && normalizedOutputs.includes('flashcard')) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'CONFLICTING_OUTPUTS',
            message: 'Request either quiz or flashcard, not both in the same call.'
          }
        });
        return;
      }

      const outputs = normalizedOutputs.length > 0 ? normalizedOutputs : ['faq'];
      const notebookTitleForArtifacts =
        (typeof payload.notebookTitle === 'string' && payload.notebookTitle.trim()) || '';

      const resultItems = [];
      for (const output of outputs) {
        if (output === 'faq') {
          const faqPrompt = `${prompt}\n\nReturn FAQs in JSON array format with fields: question, answer.`;
          const faq = await withRetry(() =>
            client.generation.chat(notebookId, faqPrompt, {
              sourceIds: sourceIds.length ? sourceIds : undefined
            })
          );
          resultItems.push({
            output: 'faq',
            type: 'chat',
            text: faq?.text || '',
            metadata: {
              citations: faq?.citations || [],
              conversationId: faq?.conversationId || null
            }
          });
          continue;
        }

        if (output === 'quiz') {
          const artifactTitle = buildArtifactTitle(
            'quiz',
            payload.artifactTitle || payload.title,
            notebookTitleForArtifacts
          );
          const artifact = await createQuizArtifactResilient(
            client,
            notebookId,
            prompt,
            sourceIds.length ? sourceIds : undefined,
            artifactTitle
          );
          const item = { output: 'quiz', artifactId: artifact.artifactId, state: artifact.state };
          if (waitForArtifacts) {
            item.artifact = await waitForArtifactReady(
              client,
              artifact.artifactId,
              notebookId,
              artifactTimeoutMs,
              pollMs
            );
          }
          resultItems.push(item);
          continue;
        }

        if (output === 'flashcard') {
          const artifactTitle = buildArtifactTitle(
            'flashcard',
            payload.artifactTitle || payload.title,
            notebookTitleForArtifacts
          );
          let artifact = await createFlashcardArtifactResilient(
            client,
            notebookId,
            prompt,
            sourceIds.length ? sourceIds : undefined,
            artifactTitle
          );
          const item = { output: 'flashcard', artifactId: artifact.artifactId, state: artifact.state };
          if (waitForArtifacts) {
            item.artifact = await waitForArtifactReady(
              client,
              artifact.artifactId,
              notebookId,
              artifactTimeoutMs,
              pollMs
            );
          }
          artifact = await verifyOrRegenerateFlashcardArtifact(
            client,
            notebookId,
            item.artifact || artifact,
            prompt,
            sourceIds.length ? sourceIds : undefined,
            artifactTitle
          );
          item.artifactId = artifact.artifactId;
          item.state = artifact.state;
          if (waitForArtifacts && (!item.artifact || item.artifact.artifactId !== artifact.artifactId)) {
            item.artifact = await waitForArtifactReady(
              client,
              artifact.artifactId,
              notebookId,
              artifactTimeoutMs,
              pollMs
            );
          }
          resultItems.push(item);
          continue;
        }

        if (output === 'study_material') {
          const artifactTitle = buildArtifactTitle(
            'study_material',
            payload.artifactTitle || payload.title,
            notebookTitleForArtifacts
          );
          const artifact = await withRetry(() =>
            client.artifacts.create(notebookId, ArtifactType.REPORT, {
              title: artifactTitle,
              instructions: prompt,
              sourceIds: sourceIds.length ? sourceIds : undefined
            })
          );
          const item = {
            output: 'study_material',
            artifactId: artifact.artifactId,
            state: artifact.state
          };
          if (waitForArtifacts) {
            item.artifact = await waitForArtifactReady(
              client,
              artifact.artifactId,
              notebookId,
              artifactTimeoutMs,
              pollMs
            );
          }
          resultItems.push(item);
          continue;
        }

        if (output === 'audio' || output === 'video') {
          let artifactSourceIds = sourceIds;
          if (output === 'video' && artifactSourceIds.length === 0) {
            const notebookSources = await client.sources.list(notebookId);
            artifactSourceIds = notebookSources.map((s) => s.sourceId).filter(Boolean);
            if (artifactSourceIds.length === 0) {
              throw new Error('video generation requires at least one source');
            }
          }

          const artifactType = output === 'audio' ? ArtifactType.AUDIO : ArtifactType.VIDEO;
          const artifactTitle = buildArtifactTitle(
            output,
            payload.artifactTitle || payload.title,
            notebookTitleForArtifacts
          );
          const artifact =
            output === 'video'
              ? await createVideoArtifactResilient(
                  client,
                  notebookId,
                  prompt,
                  artifactSourceIds.length ? artifactSourceIds : undefined,
                  artifactTitle
                )
              : await withRetry(() =>
                  client.artifacts.create(notebookId, artifactType, {
                    title: artifactTitle,
                    instructions: prompt,
                    sourceIds: artifactSourceIds.length ? artifactSourceIds : undefined
                  })
                );
          const item = { output, artifactId: artifact.artifactId, state: artifact.state };
          if (waitForArtifacts) {
            item.artifact =
              output === 'video'
                ? await waitForVideoArtifactReady(
                    client,
                    artifact.artifactId,
                    notebookId,
                    Math.max(artifactTimeoutMs, 420000),
                    Math.max(pollMs, 4000)
                  )
                : await waitForArtifactReady(
                    client,
                    artifact.artifactId,
                    notebookId,
                    artifactTimeoutMs,
                    pollMs
                  );
          }
          resultItems.push(item);
        }
      }

      const finishedJob = await saveJobRecord(jobId, {
        ...initialJob,
        status: 'completed',
        notebookId,
        createdNotebook,
        sourceIds,
        outputs: resultItems
      });

      sendJson(res, 200, {
        ok: true,
        data: {
          notebookId,
          createdNotebook,
          sourceIds,
          outputs: resultItems,
          localStore: {
            saved: true,
            jobId,
            filePath: jobFilePath(jobId),
            status: finishedJob.status
          }
        },
        jobId
      });
    } catch (error) {
      if (jobId) {
        try {
          await saveJobRecord(jobId, {
            status: 'failed',
            error: String(error?.message || error)
          });
        } catch {
          // ignore secondary failure
        }
      }
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped),
        ...(jobId
          ? {
              localStore: {
                saved: true,
                jobId,
                filePath: jobFilePath(jobId),
                status: 'failed'
              }
            }
          : {})
      });
    }
    return;
  }

  if (method === 'POST' && path === '/workflow/notebook/init') {
    const jobId = randomUUID();
    let initBody = {};
    try {
      const client = await ensureConnected();
      const body = await parseJsonBody(req);
      initBody = body;
      const notebookTitle =
        (typeof body.notebookTitle === 'string' && body.notebookTitle.trim()) ||
        `Notebook Workflow ${new Date().toISOString()}`;
      const makePublic = parseBoolean(body.makePublic, true);
      const webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';
      const allowReuseExisting = parseBoolean(body.allowReuseExisting, false);
      const fallbackToExistingOnTemporaryUnavailable = parseBoolean(
        body.fallbackToExistingOnTemporaryUnavailable,
        true
      );

      let notebookId = '';
      let createdNotebook = true;
      let initMode = 'created_new';
      try {
        const notebook = await withRetry(
          () => client.notebooks.create({ title: notebookTitle }),
          { retries: 8, delayMs: 3500 }
        );
        notebookId = notebook.projectId;
      } catch (error) {
        if (
          !isTransientServiceError(error) ||
          !(allowReuseExisting || fallbackToExistingOnTemporaryUnavailable)
        ) {
          throw error;
        }

        const notebooks = await withRetry(() => client.notebooks.list(), { retries: 3, delayMs: 1500 });
        const fallbackNotebook = notebooks.find((n) => n?.projectId);
        if (!fallbackNotebook) {
          throw error;
        }
        notebookId = fallbackNotebook.projectId;
        createdNotebook = false;
        initMode = 'reused_existing_due_temporary_unavailable';
      }

      const sourceIds = await addSourcesFromInitBody(client, notebookId, body);
      const preparedOutputs = await prepareOutputsForNotebook(client, notebookId, body, sourceIds);

      const publicUrl = makePublic ? await makeNotebookPublic(client, notebookId) : null;
      const responsePayload = {
        ok: true,
        data: {
          notebookId,
          createdNotebook,
          initMode,
          notebookTitle,
          sourceIds,
          preparedOutputs,
          publicUrl
        },
        jobId
      };

      await saveJobRecord(jobId, {
        status: 'completed',
        operation: 'notebook_init',
        ...responsePayload.data
      });

      const webhook = await maybeSendWebhook(webhookUrl, responsePayload);
      sendJson(res, 200, {
        ...responsePayload,
        localStore: {
          saved: true,
          jobId,
          filePath: jobFilePath(jobId),
          status: 'completed'
        },
        webhook
      });
    } catch (error) {
      if (isTransientServiceError(error)) {
        try {
          await saveJobRecord(jobId, {
            status: 'queued_retry',
            operation: 'notebook_init',
            error: String(error?.message || error)
          });
          queueInitNotebookRetryJob({ jobId, body: initBody });
          sendJson(res, 202, {
            ok: true,
            accepted: true,
            data: {
              jobId,
              operation: 'notebook_init',
              status: 'queued_retry',
              message:
                'NotebookLM init is temporarily unavailable. Retry has been queued in background.'
            },
            localStore: {
              saved: true,
              jobId,
              filePath: jobFilePath(jobId),
              status: 'queued_retry'
            }
          });
          return;
        } catch {
          // fallback to normal error handling below
        }
      }
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped),
        localStore: {
          saved: true,
          jobId,
          filePath: jobFilePath(jobId),
          status: 'failed'
        }
      });
    }
    return;
  }

  if (method === 'POST' && path === '/workflow/artifact/generate') {
    const jobId = randomUUID();
    try {
      const client = await ensureConnected();
      const body = await parseJsonBody(req);
      const notebookId = typeof body.notebookId === 'string' ? body.notebookId.trim() : '';
      const output = normalizeArtifactKey(body.type || body.output || '');

      const outputsFromList = Array.from(
        new Set(parseOutputs(body.outputs).map(normalizeArtifactKey).filter(Boolean))
      );
      if (
        output &&
        outputsFromList.length > 0 &&
        (outputsFromList.length > 1 || !outputsFromList.includes(output))
      ) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'CONFLICTING_OUTPUTS',
            message:
              'When type/output is provided, outputs must match exactly that single artifact type.'
          }
        });
        return;
      }

      const prompt =
        (typeof body.prompt === 'string' && body.prompt.trim()) ||
        'Create a high-quality output from notebook sources.';
      const webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';
      const waitForReady = parseBoolean(body.waitForReady, true);
      const makePublic = parseBoolean(body.makePublic, true);
      const sourceIds = Array.isArray(body.sourceIds)
        ? body.sourceIds.map((v) => String(v).trim()).filter(Boolean)
        : [];
      const artifactTitle = buildArtifactTitle(
        output,
        body.artifactTitle || body.title,
        body.notebookTitle || ''
      );
      if (!notebookId) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: 'notebookId is required' }
        });
        return;
      }
      if (!output) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'type/output must be one of: faq, quiz, flashcard, study_material, video, audio'
          }
        });
        return;
      }

      await saveJobRecord(jobId, {
        status: 'started',
        createdAt: new Date().toISOString(),
        notebookId,
        output,
        prompt
      });

      let generated = null;
      let artifactId = null;
      let publicUrl = null;
      let artifactLink = null;

      if (output === 'faq') {
        const faqPrompt = `${prompt}\n\nReturn FAQs in JSON array format with fields: question, answer.`;
        const faq = await withRetry(() =>
          client.generation.chat(notebookId, faqPrompt, {
            sourceIds: sourceIds.length ? sourceIds : undefined
          })
        );
        generated = {
          output: 'faq',
          type: 'chat',
          text: faq?.text || '',
          citations: faq?.citations || [],
          conversationId: faq?.conversationId || null
        };
      } else {
        const artifactType = toArtifactType(output);
        let finalSourceIds = sourceIds;

        if (output === 'video' && finalSourceIds.length === 0) {
          const notebookSources = await client.sources.list(notebookId);
          finalSourceIds = notebookSources.map((s) => s.sourceId).filter(Boolean);
          if (finalSourceIds.length === 0) {
            throw new Error('video generation requires at least one source');
          }
        }

        let createdArtifact;
        try {
          switch (output) {
            case 'video':
              createdArtifact = await createVideoArtifactResilient(
                client,
                notebookId,
                prompt,
                finalSourceIds.length ? finalSourceIds : undefined,
                artifactTitle
              );
              break;
            case 'quiz':
              createdArtifact = await createQuizArtifactResilient(
                client,
                notebookId,
                prompt,
                finalSourceIds.length ? finalSourceIds : undefined,
                artifactTitle
              );
              break;
            case 'flashcard':
              createdArtifact = await createFlashcardArtifactResilient(
                client,
                notebookId,
                prompt,
                finalSourceIds.length ? finalSourceIds : undefined,
                artifactTitle
              );
              break;
            case 'audio':
              createdArtifact = await withRetry(() =>
                client.artifacts.create(notebookId, ArtifactType.AUDIO, {
                  title: artifactTitle,
                  instructions: prompt,
                  sourceIds: finalSourceIds.length ? finalSourceIds : undefined
                })
              );
              break;
            case 'study_material':
              createdArtifact = await withRetry(() =>
                client.artifacts.report.create(notebookId, {
                  title: artifactTitle,
                  instructions: prompt,
                  sourceIds: finalSourceIds.length ? finalSourceIds : undefined
                })
              );
              break;
            default:
              createdArtifact = await withRetry(() =>
                client.artifacts.create(notebookId, artifactType, {
                  title: artifactTitle,
                  instructions: prompt,
                  sourceIds: finalSourceIds.length ? finalSourceIds : undefined
                })
              );
          }
        } catch (error) {
          if (output === 'video' && isTransientServiceError(error)) {
            await saveJobRecord(jobId, {
              status: 'queued_retry',
              notebookId,
              output: 'video',
              error: String(error?.message || error),
              sourceIds: finalSourceIds
            });

            queueVideoRetryJob({
              jobId,
              notebookId,
              prompt,
              sourceIds: finalSourceIds.length ? finalSourceIds : undefined,
              artifactTitle,
              notebookTitle: body.notebookTitle || '',
              waitForReady,
              timeoutMs: Math.max(parseNumber(body.artifactTimeoutMs, 300000), 420000),
              pollMs: Math.max(parseNumber(body.pollMs, 2500), 4000),
              makePublic,
              webhookUrl
            });

            const queuedPayload = {
              ok: true,
              accepted: true,
              data: {
                jobId,
                notebookId,
                output: 'video',
                status: 'queued_retry',
                message:
                  'NotebookLM video service is temporarily unavailable. Retry has been queued in background.'
              }
            };

            const webhook = await maybeSendWebhook(webhookUrl, queuedPayload);
            sendJson(res, 202, {
              ...queuedPayload,
              localStore: {
                saved: true,
                jobId,
                filePath: jobFilePath(jobId),
                status: 'queued_retry'
              },
              webhook
            });
            return;
          }
          if (output === 'quiz' && isTransientServiceError(error)) {
            await saveJobRecord(jobId, {
              status: 'queued_retry',
              notebookId,
              output: 'quiz',
              error: String(error?.message || error),
              sourceIds: finalSourceIds
            });

            queueQuizRetryJob({
              jobId,
              notebookId,
              prompt,
              sourceIds: finalSourceIds.length ? finalSourceIds : undefined,
              artifactTitle,
              notebookTitle: body.notebookTitle || '',
              waitForReady,
              timeoutMs: parseNumber(body.artifactTimeoutMs, 300000),
              pollMs: parseNumber(body.pollMs, 2500),
              makePublic,
              webhookUrl
            });

            const queuedPayload = {
              ok: true,
              accepted: true,
              data: {
                jobId,
                notebookId,
                output: 'quiz',
                status: 'queued_retry',
                message:
                  'NotebookLM quiz service is temporarily unavailable. Retry has been queued in background.'
              }
            };

            const webhook = await maybeSendWebhook(webhookUrl, queuedPayload);
            sendJson(res, 202, {
              ...queuedPayload,
              localStore: {
                saved: true,
                jobId,
                filePath: jobFilePath(jobId),
                status: 'queued_retry'
              },
              webhook
            });
            return;
          }
          throw error;
        }
        artifactId = createdArtifact.artifactId;

        let artifact = createdArtifact;
        if (waitForReady) {
          artifact =
            output === 'video'
              ? await waitForVideoArtifactReady(
                  client,
                  artifactId,
                  notebookId,
                  Math.max(parseNumber(body.artifactTimeoutMs, 300000), 420000),
                  Math.max(parseNumber(body.pollMs, 2500), 4000)
                )
              : await waitForArtifactReady(
                  client,
                  artifactId,
                  notebookId,
                  parseNumber(body.artifactTimeoutMs, 300000),
                  parseNumber(body.pollMs, 2500)
                );
        }

        if (output === 'flashcard') {
          try {
            artifact = await verifyOrRegenerateFlashcardArtifact(
              client,
              notebookId,
              artifact,
              prompt,
              finalSourceIds.length ? finalSourceIds : undefined,
              artifactTitle
            );
            artifactId = artifact.artifactId;
            if (waitForReady && artifact?.state !== 2) {
              artifact = await waitForArtifactReady(
                client,
                artifactId,
                notebookId,
                parseNumber(body.artifactTimeoutMs, 300000),
                parseNumber(body.pollMs, 2500)
              );
            }
          } catch (flashcardError) {
            if (flashcardError?.name === 'NotebookLMFlashcardMismatchError') {
              const fallback = await generateFlashcardsFallback(
                client,
                notebookId,
                prompt,
                finalSourceIds.length ? finalSourceIds : undefined
              );
              generated = fallback;
              artifactId = null;
            } else {
              throw flashcardError;
            }
          }
        }

        if (output === 'flashcard' && artifactId) {
          try {
            const normalized = await normalizeFlashcardArtifactTitle(
              client,
              artifactId,
              artifactTitle,
              notebookId
            );
            if (normalized) {
              artifact = normalized;
            }
          } catch {
            // ignore title normalization failure
          }
        }

        if (makePublic) {
          publicUrl = await makeNotebookPublic(client, notebookId);
        }

        if (output === 'video' || output === 'audio') {
          try {
            const details = await client.artifacts.get(artifactId, notebookId);
            artifactLink = details?.videoData || details?.audioData || null;
          } catch {
            // ignore link retrieval failure
          }
        }

        if (!generated) {
          generated = {
            output,
            artifactId,
            state: artifact?.state,
            artifact,
            artifactLink
          };
        }
      }

      const responsePayload = {
        ok: true,
        data: {
          jobId,
          notebookId,
          output,
          generated,
          publicUrl
        }
      };

      await saveJobRecord(jobId, {
        status: 'completed',
        notebookId,
        output,
        artifactId,
        publicUrl,
        generated
      });

      const webhook = await maybeSendWebhook(webhookUrl, responsePayload);
      sendJson(res, 200, {
        ...responsePayload,
        localStore: {
          saved: true,
          jobId,
          filePath: jobFilePath(jobId),
          status: 'completed'
        },
        webhook
      });
    } catch (error) {
      try {
        await saveJobRecord(jobId, {
          status: 'failed',
          error: String(error?.message || error)
        });
      } catch {
        // ignore
      }
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped),
        localStore: {
          saved: true,
          jobId,
          filePath: jobFilePath(jobId),
          status: 'failed'
        }
      });
    }
    return;
  }

  if (method === 'GET' && path.startsWith('/jobs/')) {
    try {
      const jobId = path.replace('/jobs/', '').trim();
      if (!jobId) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'jobId is required'
          }
        });
        return;
      }
      const job = await loadJobRecord(jobId);
      sendJson(res, 200, {
        ok: true,
        data: job
      });
    } catch (error) {
      sendJson(res, 404, {
        ok: false,
        error: {
          code: 'JOB_NOT_FOUND',
          message: 'Job not found in local storage'
        }
      });
    }
    return;
  }

  if (method === 'POST' && path === '/artifacts/status') {
    try {
      const client = await ensureConnected();
      const body = await parseJsonBody(req);
      const notebookId = typeof body.notebookId === 'string' ? body.notebookId.trim() : '';
      const artifactIds = Array.isArray(body.artifactIds)
        ? body.artifactIds.map((v) => String(v).trim()).filter(Boolean)
        : [];

      if (!notebookId || artifactIds.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'notebookId and artifactIds[] are required'
          }
        });
        return;
      }

      const artifacts = [];
      for (const artifactId of artifactIds) {
        try {
          const artifact = await client.artifacts.get(artifactId, notebookId);
          artifacts.push({ artifactId, ok: true, artifact });
        } catch (error) {
          artifacts.push({
            artifactId,
            ok: false,
            error: String(error?.message || error)
          });
        }
      }

      sendJson(res, 200, {
        ok: true,
        data: {
          notebookId,
          artifacts
        }
      });
    } catch (error) {
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    }
    return;
  }

  if (method === 'GET' && path === '/notebooks') {
    try {
      const client = await ensureConnected();
      const notebooks = await client.notebooks.list();
      sendJson(res, 200, { ok: true, data: notebooks });
    } catch (error) {
      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    }
    return;
  }

  if (method === 'POST' && path === '/notebooks') {
    try {
      const body = await parseJsonBody(req);
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';

      if (!title) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: 'title is required' }
        });
        return;
      }

      const client = await ensureConnected();
      const notebook = await client.notebooks.create({
        title,
        emoji: emoji || undefined
      });

      sendJson(res, 201, { ok: true, data: notebook });
    } catch (error) {
      if (error?.message === 'Invalid JSON body' || error?.message === 'Request body too large') {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'BAD_REQUEST', message: error.message }
        });
        return;
      }

      const mapped = mapAuthError(error);
      sendJson(res, mapped.statusCode, {
        ok: false,
        error: errorPayload(error, mapped)
      });
    }
    return;
  }

  sendJson(res, 404, {
    ok: false,
    error: { code: 'NOT_FOUND', message: 'Route not found' }
  });
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    sendJson(res, 500, {
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: error?.message || 'Unexpected server error'
      }
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`NotebookLM API server running on http://${HOST}:${PORT}`);
});

process.on('SIGINT', () => {
  if (sdk) {
    sdk.dispose();
  }
  process.exit(0);
});
