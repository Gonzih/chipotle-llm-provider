/**
 * chipotle-llm-provider
 *
 * OpenAI-compatible HTTP API backed by Chipotle's Pepper AI chatbot (IPsoft Amelia).
 * Drop-in replacement for any OpenAI client — just point baseURL here.
 *
 * Endpoints:
 *   GET  /v1/models                     → list available "models"
 *   POST /v1/chat/completions           → chat (streaming + non-streaming)
 *   GET  /health                        → health check
 */

import express, { Request, Response } from 'express';
import { AmeliaClient } from './amelia';

const app = express();
app.use(express.json());

const PORT = process.env.PORT ?? 3000;

// Pool of Amelia clients — one per concurrent session
const clientPool: AmeliaClient[] = [];
const MAX_POOL_SIZE = parseInt(process.env.MAX_POOL_SIZE ?? '5', 10);

async function getClient(): Promise<AmeliaClient> {
  if (clientPool.length > 0) {
    return clientPool.pop()!;
  }
  const client = new AmeliaClient();
  await client.init();
  await client.connect();
  return client;
}

async function releaseClient(client: AmeliaClient): Promise<void> {
  if (clientPool.length < MAX_POOL_SIZE) {
    clientPool.push(client);
  } else {
    await client.close();
  }
}

// ─── GET /health ─────────────────────────────────────────────────────────────

app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', poolSize: clientPool.length });
});

// ─── GET /v1/models ──────────────────────────────────────────────────────────

app.get('/v1/models', (_req: Request, res: Response) => {
  res.json({
    object: 'list',
    data: [
      {
        id: 'pepper-1',
        object: 'model',
        created: 1700000000,
        owned_by: 'chipotle',
        permission: [],
        root: 'pepper-1',
        parent: null,
      },
    ],
  });
});

// ─── POST /v1/chat/completions ───────────────────────────────────────────────

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
}

app.post('/v1/chat/completions', async (req: Request, res: Response) => {
  const body = req.body as ChatCompletionRequest;
  const { messages, stream = false } = body;

  // Extract the last user message
  const userMessages = messages.filter((m) => m.role === 'user');
  const lastUser = userMessages[userMessages.length - 1];

  if (!lastUser) {
    res.status(400).json({ error: 'No user message provided' });
    return;
  }

  // Build prompt: include system message if present
  const systemMsg = messages.find((m) => m.role === 'system');
  const prompt = systemMsg
    ? `${systemMsg.content}\n\n${lastUser.content}`
    : lastUser.content;

  const requestId = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  let client: AmeliaClient | null = null;

  try {
    client = await getClient();
    const responseText = await client.chat(prompt);
    await releaseClient(client);
    client = null;

    if (stream) {
      // SSE streaming response
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const chunk = {
        id: requestId,
        object: 'chat.completion.chunk',
        created,
        model: 'pepper-1',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: responseText },
            finish_reason: null,
          },
        ],
      };

      res.write(`data: ${JSON.stringify(chunk)}\n\n`);

      const done = {
        id: requestId,
        object: 'chat.completion.chunk',
        created,
        model: 'pepper-1',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      };

      res.write(`data: ${JSON.stringify(done)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.json({
        id: requestId,
        object: 'chat.completion',
        created,
        model: 'pepper-1',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: responseText,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: prompt.split(' ').length,
          completion_tokens: responseText.split(' ').length,
          total_tokens: prompt.split(' ').length + responseText.split(' ').length,
        },
      });
    }
  } catch (err) {
    if (client) {
      await client.close().catch(() => {});
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error('Chat error:', message);
    res.status(500).json({ error: { message, type: 'server_error' } });
  }
});

// ─── Start ───────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`chipotle-llm-provider running on http://localhost:${PORT}`);
  console.log(`OpenAI-compatible endpoint: http://localhost:${PORT}/v1/chat/completions`);
});

export default app;
