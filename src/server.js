const path = require('node:path');
const express = require('express');
const { parse } = require('csv-parse/sync');
const { createDatabase, createCardStore } = require('./db');
const { validateCard, validateListName } = require('./validation');
const { createRateLimiter } = require('./rate-limit');

function createApp({ store = createCardStore(createDatabase(), process.env.COLLECTION_NAMESPACE_ID || 'personal') } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', createRateLimiter());
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/api/lists', (_req, res) => {
    res.json({ lists: store.lists(), defaultListId: store.defaultListId });
  });

  app.post('/api/lists', (req, res) => {
    const result = validateListName(req.body?.name);
    if (!result.success) return res.status(400).json({ error: 'List validation failed', errors: result.errors });
    try {
      const list = store.createList(result.data);
      return res.status(201).json({ list, summary: store.count(list.id) });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(409).json({ error: 'A list with this name already exists.', errors: [{ field: 'name', message: 'Choose a different list name.' }] });
      }
      throw error;
    }
  });

  app.get('/api/cards', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 100) : '';
    const page = Math.min(100000, Math.max(0, Number.parseInt(req.query.page, 10) || 0));
    const listId = req.query.listId === undefined ? store.defaultListId : Number(req.query.listId);
    if (!Number.isInteger(listId) || listId < 1) return res.status(400).json({ error: 'A valid listId is required.' });
    const list = store.getList(listId);
    if (!list) return res.status(404).json({ error: 'List not found.' });
    const cards = store.list({ search, limit: 500, offset: page * 500, listId });
    return res.json({ cards, list, summary: store.count(listId), page, pageSize: 500 });
  });

  app.post('/api/cards', (req, res) => {
    const listId = req.body?.listId === undefined ? store.defaultListId : Number(req.body.listId);
    if (!Number.isInteger(listId) || listId < 1) return res.status(400).json({ error: 'A valid listId is required.' });
    const cardInput = { ...(req.body || {}) };
    delete cardInput.listId;
    const result = validateCard(cardInput);
    if (!result.success) return res.status(400).json({ error: 'Card validation failed', errors: result.errors });
    try {
      store.addMany([result.data], listId);
      return res.status(201).json({ message: 'Card saved to the selected list. Matching copies in that list are combined.', summary: store.count(listId) });
    } catch (error) {
      if (error.code === 'LIST_NOT_FOUND') return res.status(404).json({ error: 'List not found.' });
      throw error;
    }
  });

  app.post('/api/cards/import', express.text({ type: ['text/csv', 'text/plain'], limit: '5mb' }), (req, res) => {
    const listId = req.query.listId === undefined ? store.defaultListId : Number(req.query.listId);
    if (!Number.isInteger(listId) || listId < 1) return res.status(400).json({ error: 'A valid listId is required.' });
    if (!store.getList(listId)) return res.status(404).json({ error: 'List not found.' });
    let rows;
    try {
      rows = parse(req.body || '', { columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: false });
    } catch (error) {
      return res.status(400).json({ error: 'Could not parse CSV', details: error.message });
    }
    if (!rows.length) return res.status(400).json({ error: 'CSV must include at least one card row.' });
    if (rows.length > 5000) return res.status(413).json({ error: 'CSV is limited to 5,000 card rows.' });
    const required = ['name', 'setCode', 'setName', 'collectorNumber', 'finish', 'condition', 'quantity', 'scryfallId'];
    const headers = Object.keys(rows[0]);
    const missingHeaders = required.filter((header) => !headers.includes(header));
    if (missingHeaders.length) return res.status(400).json({ error: 'CSV is missing required columns', errors: missingHeaders.map((field) => ({ field, message: `Column ${field} is required` })) });
    const errors = [];
    const cards = [];
    rows.forEach((row, index) => {
      const result = validateCard(row);
      if (result.success) cards.push(result.data);
      else result.errors.forEach((issue) => errors.push({ row: index + 2, ...issue }));
    });
    if (errors.length) return res.status(400).json({ error: 'CSV validation failed; no rows were imported.', errors: errors.slice(0, 100), totalErrors: errors.length });
    store.addMany(cards, listId);
    return res.status(201).json({ imported: cards.length, message: 'Rows imported to the selected list. Matching copies in that list were combined.', summary: store.count(listId) });
  });

  app.post('/api/cards/:cardId/move', (req, res) => {
    const cardId = Number(req.params.cardId);
    const fromListId = Number(req.body?.fromListId);
    const toListId = Number(req.body?.toListId);
    if (![cardId, fromListId, toListId].every((value) => Number.isInteger(value) && value > 0)) {
      return res.status(400).json({ error: 'Card and list IDs must be positive integers.' });
    }
    try {
      const result = store.moveCard(cardId, fromListId, toListId);
      if (!result.moved) return res.status(400).json({ error: 'Choose a different destination list.' });
      return res.json({ message: 'Card moved. Matching copies in the destination list were combined.', ...result, summary: store.count(toListId) });
    } catch (error) {
      if (error.code === 'LIST_NOT_FOUND') return res.status(404).json({ error: 'Source or destination list not found.' });
      if (error.code === 'CARD_NOT_FOUND_IN_LIST') return res.status(404).json({ error: 'Card not found in the source list.' });
      throw error;
    }
  });

  app.get('/api/template.csv', (_req, res) => {
    res.type('text/csv').send('name,setCode,setName,collectorNumber,finish,condition,quantity,scryfallId\n');
  });

  app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found' }));
  app.use((error, _req, res, _next) => {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error(error);
    res.status(status).json({ error: status === 500 ? 'Unexpected server error' : 'Request could not be processed' });
  });
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createApp().listen(port, host, () => console.log(`MTG collection is available at http://${host}:${port}`));
}

module.exports = { createApp };
