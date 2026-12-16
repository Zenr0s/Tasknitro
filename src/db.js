const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

function createDatabase(filename = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'collection.sqlite')) {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      set_code TEXT NOT NULL,
      set_name TEXT NOT NULL,
      collector_number TEXT NOT NULL,
      finish TEXT NOT NULL CHECK (finish IN ('nonfoil', 'foil', 'etched')),
      condition TEXT NOT NULL CHECK (condition IN ('NM', 'LP', 'MP', 'HP', 'DMG')),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      scryfall_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (namespace_id, scryfall_id, finish, condition)
    );
    CREATE INDEX IF NOT EXISTS cards_namespace_name_idx ON cards(namespace_id, name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS cards_namespace_set_idx ON cards(namespace_id, set_code, collector_number);

    CREATE TABLE IF NOT EXISTS collection_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace_id TEXT NOT NULL,
      name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (namespace_id, name COLLATE NOCASE)
    );
    CREATE INDEX IF NOT EXISTS lists_namespace_name_idx ON collection_lists(namespace_id, name COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS list_cards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace_id TEXT NOT NULL,
      list_id INTEGER NOT NULL REFERENCES collection_lists(id) ON DELETE RESTRICT,
      card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE RESTRICT,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (namespace_id, list_id, card_id)
    );
    CREATE INDEX IF NOT EXISTS list_cards_namespace_list_idx ON list_cards(namespace_id, list_id, card_id);
  `);
  return db;
}

function createCardStore(db, namespaceId) {
  if (!namespaceId || !namespaceId.trim()) throw new Error('COLLECTION_NAMESPACE_ID must not be empty');

  const createDefaultList = db.prepare(`
    INSERT OR IGNORE INTO collection_lists (namespace_id, name) VALUES (?, 'Collection')
  `);
  createDefaultList.run(namespaceId);
  const defaultList = db.prepare('SELECT id FROM collection_lists WHERE namespace_id = ? AND name = ? COLLATE NOCASE').get(namespaceId, 'Collection');
  const defaultListId = defaultList.id;

  // Additive migration: preserve existing card rows and associate unassigned cards with the default list.
  db.prepare(`
    INSERT OR IGNORE INTO list_cards (namespace_id, list_id, card_id, quantity)
    SELECT c.namespace_id, ?, c.id, c.quantity
    FROM cards AS c
    WHERE c.namespace_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM list_cards AS lc
        WHERE lc.namespace_id = c.namespace_id AND lc.card_id = c.id
      )
  `).run(defaultListId, namespaceId);

  const addCardMetadata = db.prepare(`
    INSERT INTO cards (namespace_id, name, set_code, set_name, collector_number, finish, condition, quantity, scryfall_id)
    VALUES (@namespaceId, @name, @setCode, @setName, @collectorNumber, @finish, @condition, @quantity, @scryfallId)
    ON CONFLICT(namespace_id, scryfall_id, finish, condition) DO UPDATE SET
      quantity = cards.quantity + excluded.quantity,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `);
  const findCardId = db.prepare(`
    SELECT id FROM cards
    WHERE namespace_id = ? AND scryfall_id = ? AND finish = ? AND condition = ?
  `);
  const addListCard = db.prepare(`
    INSERT INTO list_cards (namespace_id, list_id, card_id, quantity)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(namespace_id, list_id, card_id) DO UPDATE SET quantity = list_cards.quantity + excluded.quantity
  `);

  return {
    defaultListId,
    lists() {
      return db.prepare(`
        SELECT l.id, l.name,
          COUNT(lc.card_id) AS count,
          COALESCE(SUM(lc.quantity), 0) AS copies
        FROM collection_lists AS l
        LEFT JOIN list_cards AS lc ON lc.list_id = l.id AND lc.namespace_id = l.namespace_id
        WHERE l.namespace_id = ?
        GROUP BY l.id, l.name
        ORDER BY CASE WHEN l.id = ? THEN 0 ELSE 1 END, l.name COLLATE NOCASE
      `).all(namespaceId, defaultListId);
    },
    getList(listId) {
      return db.prepare(`
        SELECT id, name FROM collection_lists WHERE namespace_id = ? AND id = ?
      `).get(namespaceId, listId);
    },
    createList(name) {
      const insert = db.prepare('INSERT INTO collection_lists (namespace_id, name) VALUES (?, ?)');
      const info = insert.run(namespaceId, name);
      return this.getList(Number(info.lastInsertRowid));
    },
    addMany(cards, listId = defaultListId) {
      const selectedList = this.getList(listId);
      if (!selectedList) {
        const error = new Error('The selected list does not exist');
        error.code = 'LIST_NOT_FOUND';
        throw error;
      }
      const save = db.transaction((items) => items.map((card) => {
        addCardMetadata.run({ ...card, namespaceId });
        const cardRow = findCardId.get(namespaceId, card.scryfallId, card.finish, card.condition);
        addListCard.run(namespaceId, listId, cardRow.id, card.quantity);
      }));
      return save(cards);
    },
    list({ search = '', limit = 500, offset = 0, listId = defaultListId } = {}) {
      const selectedList = this.getList(listId);
      if (!selectedList) {
        const error = new Error('The selected list does not exist');
        error.code = 'LIST_NOT_FOUND';
        throw error;
      }
      const term = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      return db.prepare(`
        SELECT c.id, c.name, c.set_code AS setCode, c.set_name AS setName,
          c.collector_number AS collectorNumber, c.finish, c.condition,
          lc.quantity, c.scryfall_id AS scryfallId,
          c.created_at AS createdAt, c.updated_at AS updatedAt
        FROM list_cards AS lc
        JOIN cards AS c ON c.id = lc.card_id AND c.namespace_id = lc.namespace_id
        WHERE lc.namespace_id = ? AND lc.list_id = ?
          AND (? = '' OR c.name LIKE ? ESCAPE '\\' OR c.set_name LIKE ? ESCAPE '\\' OR c.set_code LIKE ? ESCAPE '\\' OR c.collector_number LIKE ? ESCAPE '\\')
        ORDER BY c.name COLLATE NOCASE, c.set_code, c.collector_number
        LIMIT ? OFFSET ?
      `).all(namespaceId, listId, search, term, term, term, term, limit, offset);
    },
    count(listId = defaultListId) {
      const selectedList = this.getList(listId);
      if (!selectedList) {
        const error = new Error('The selected list does not exist');
        error.code = 'LIST_NOT_FOUND';
        throw error;
      }
      return db.prepare(`
        SELECT COUNT(*) AS count, COALESCE(SUM(quantity), 0) AS copies
        FROM list_cards WHERE namespace_id = ? AND list_id = ?
      `).get(namespaceId, listId);
    },
    moveCard(cardId, fromListId, toListId) {
      if (fromListId === toListId) return { moved: false, quantity: 0 };
      const move = db.transaction(() => {
        if (!this.getList(fromListId) || !this.getList(toListId)) {
          const error = new Error('The source or destination list does not exist');
          error.code = 'LIST_NOT_FOUND';
          throw error;
        }
        const entry = db.prepare(`
          SELECT quantity FROM list_cards
          WHERE namespace_id = ? AND list_id = ? AND card_id = ?
        `).get(namespaceId, fromListId, cardId);
        if (!entry) {
          const error = new Error('Card was not found in the source list');
          error.code = 'CARD_NOT_FOUND_IN_LIST';
          throw error;
        }
        addListCard.run(namespaceId, toListId, cardId, entry.quantity);
        db.prepare('DELETE FROM list_cards WHERE namespace_id = ? AND list_id = ? AND card_id = ?').run(namespaceId, fromListId, cardId);
        return { moved: true, quantity: entry.quantity };
      });
      return move();
    }
  };
}

module.exports = { createDatabase, createCardStore };
