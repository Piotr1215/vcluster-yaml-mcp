import { spawn } from 'node:child_process';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Runs the real server behind a proxy that cuts idle connections, as cloudflared does in
// production, and counts what a real SDK client sends (#81).
const IDLE_CUT_MS = 300;

describe('HTTP endpoint behind a proxy with an idle timeout', () => {
  let child;
  let proxy;
  let serverUrl;
  let proxyUrl;
  const seen = [];

  beforeAll(async () => {
    child = spawn('node_modules/.bin/tsx', ['src/http-server.ts'], {
      env: { ...process.env, PORT: '0', REQUIRE_AUTH: 'false' }
    });
    const port = await new Promise((resolve, reject) => {
      let log = '';
      child.stdout.on('data', (chunk) => {
        log += chunk;
        const match = log.match(/running on port (\d+)/);
        if (match) resolve(Number(match[1]));
      });
      child.on('exit', (code) => reject(new Error(`server exited with ${code}: ${log}`)));
    });
    serverUrl = `http://127.0.0.1:${port}/mcp`;

    proxy = http.createServer((req, res) => {
      seen.push(req.method);
      const upstream = http.request(
        { host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers },
        (answer) => {
          res.writeHead(answer.statusCode, answer.headers);
          res.flushHeaders();
          answer.pipe(res);
          answer.on('error', () => res.destroy());
        }
      );
      upstream.on('error', () => res.destroy());
      upstream.setTimeout(IDLE_CUT_MS, () => upstream.destroy());
      req.pipe(upstream);
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyUrl = `http://127.0.0.1:${proxy.address().port}/mcp`;
  }, 30000);

  afterAll(() => {
    proxy?.close();
    proxy?.closeAllConnections();
    child?.removeAllListeners('exit');
    child?.kill();
  });

  it.each(['GET', 'DELETE'])('answers %s with 405 and names the allowed method', async (method) => {
    const response = await fetch(serverUrl, {
      method,
      headers: { Accept: 'text/event-stream' },
      signal: AbortSignal.timeout(5000)
    });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('lets a client connect and call without ever reconnecting', async () => {
    const errors = [];
    const client = new Client({ name: 'test', version: '1.0.0' });
    client.onerror = (error) => errors.push(error.message);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(proxyUrl), {
        reconnectionOptions: {
          initialReconnectionDelay: 50,
          maxReconnectionDelay: 50,
          reconnectionDelayGrowFactor: 1,
          maxRetries: 100
        }
      })
    );
    // Several idle cuts: a client holding a stream would lose it and ask again each time.
    await new Promise((resolve) => setTimeout(resolve, IDLE_CUT_MS * 5));
    const { tools } = await client.listTools();
    await client.close();

    expect(tools.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(seen.filter((method) => method === 'GET')).toHaveLength(1);
  });
});
