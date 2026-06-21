const express = require('express');
const path = require('node:path');
const config = require('./config');
const { normalizeQuery, validateSearchQuery } = require('./lib/normalize');

function publicResult(entry) {
  const result = { query: entry.query, count: entry.count };
  if (entry.trendScore !== undefined) result.trendScore = entry.trendScore;
  return result;
}

function createApp(services) {
  const { cache, trending, batchWriter, metrics, database } = services;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));
  app.use(metrics.middleware());

  app.get('/suggest', async (request, response, next) => {
    try {
    const startedAt = process.hrtime.bigint();
    const rawPrefix = request.query.q;
    const mode = request.query.mode || 'count';
    if (rawPrefix === undefined) return response.status(400).json({ error: 'q query parameter is required' });
    if (typeof rawPrefix !== 'string') return response.status(400).json({ error: 'q must be a string' });
    if (!['count', 'trend'].includes(mode)) return response.status(400).json({ error: 'mode must be count or trend' });
    const prefix = normalizeQuery(rawPrefix);
    if (prefix.length > config.maxQueryLength) {
      return response.status(400).json({ error: `q must be at most ${config.maxQueryLength} characters` });
    }
    if (!prefix) return response.json({ suggestions: [], cached: false, latencyMs: 0 });

    let suggestions = await cache.get(prefix, mode);
    const cached = suggestions !== null;
    if (!cached) {
      if (mode === 'trend') {
        const recentCounts = trending.getWeightedRecentCounts();
        const historical = database.getSuggestions(prefix, 100, 100);
        const recentMatching = [...recentCounts.keys()]
          .filter((query) => query.startsWith(prefix))
          .sort((a, b) => recentCounts.get(b) - recentCounts.get(a))
          .slice(0, 100);
        const candidates = new Map(historical.map((entry) => [entry.normalizedQuery, entry]));
        for (const entry of database.getQueries(recentMatching)) candidates.set(entry.normalizedQuery, entry);
        suggestions = trending.rankEntries(
          [...candidates.values()],
          database.getMaxCount(),
          recentCounts,
          config.suggestionLimit
        );
      } else {
        suggestions = database.getSuggestions(prefix, config.suggestionLimit);
      }
      await cache.set(prefix, mode, suggestions);
    }
    const latencyMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    metrics.recordSuggestion(latencyMs);
    response.json({
      suggestions: suggestions.map(publicResult),
      cached,
      latencyMs: Number(latencyMs.toFixed(3))
    });
    } catch (error) {
      next(error);
    }
  });

  app.post('/search', async (request, response, next) => {
    try {
    const validation = validateSearchQuery(request.body?.query, config.maxQueryLength);
    if (!validation.valid) return response.status(400).json({ error: validation.error });
    trending.recordSearch(validation.normalizedQuery);
    await cache.invalidateTrendQuery(validation.normalizedQuery);
    batchWriter.enqueue(validation.normalizedQuery, validation.displayQuery);
    response.status(202).json({ message: 'Searched', query: validation.displayQuery });
    } catch (error) {
      next(error);
    }
  });

  app.get('/trending', (_request, response) => {
    response.json({ trending: trending.getTrending(database, config.suggestionLimit).map(publicResult) });
  });

  app.get('/cache/debug', async (request, response, next) => {
    try {
    const prefix = typeof request.query.prefix === 'string' ? normalizeQuery(request.query.prefix) : '';
    const mode = request.query.mode || 'count';
    if (!prefix) return response.status(400).json({ error: 'prefix is required' });
    if (!['count', 'trend'].includes(mode)) return response.status(400).json({ error: 'mode must be count or trend' });
    response.json(await cache.debug(prefix, mode));
    } catch (error) {
      next(error);
    }
  });

  app.get('/stats', async (_request, response, next) => {
    try {
    const cacheStats = await cache.getAggregateStats();
    const attempts = cacheStats.hits + cacheStats.misses;
    response.json({
      ...metrics.snapshot(),
      cache: {
        ...cacheStats,
        hitRate: attempts ? Number(((cacheStats.hits / attempts) * 100).toFixed(2)) : 0,
        backend: cache.backend,
        nodes: await cache.nodeStats(),
        distribution: cache.ring.getDistribution()
      },
      database: database.getMetrics(),
      batch: batchWriter.getStats(),
      dataset: { rows: database.getCount(), source: 'Wikimedia Pageviews (CC0)' }
    });
    } catch (error) {
      next(error);
    }
  });

  if (config.environment !== 'production') {
    app.post('/flush', async (_request, response, next) => {
      try {
        response.json(await batchWriter.flush());
      } catch (error) {
        next(error);
      }
    });

    app.post('/cache/nodes/:nodeId', async (request, response, next) => {
      try {
      const action = request.body?.action;
      if (!['add', 'remove'].includes(action)) {
        return response.status(400).json({ error: 'action must be add or remove' });
      }
      const sampleKeys = Array.from({ length: 1000 }, (_, index) => `sample-prefix-${index}`);
      response.json(await cache.simulateMembership({ action, nodeId: request.params.nodeId, sampleKeys }));
      } catch (error) {
        next(error);
      }
    });
  }

  app.use(express.static(path.join(config.root, 'public')));
  app.get('*splat', (_request, response) => response.sendFile(path.join(config.root, 'public', 'index.html')));
  app.use((error, _request, response, _next) => {
    console.error(error);
    response.status(500).json({ error: 'Internal server error' });
  });
  return app;
}

module.exports = createApp;
