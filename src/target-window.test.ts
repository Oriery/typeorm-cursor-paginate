import {
  Column,
  DataSource,
  Entity,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  type EntitySubscriberInterface,
  type Logger,
} from "typeorm";
import { CursorPaginator } from "./index";

@Entity()
class WindowItem {
  @PrimaryColumn("integer")
  id!: number;

  @Column("text")
  scope!: string;

  @Column("text")
  label!: string;

  @Column("integer", { nullable: true })
  rank!: number | null;

  @OneToMany(() => WindowEntry, (entry) => entry.item)
  entries!: WindowEntry[];
}

@Entity()
class WindowEntry {
  @PrimaryColumn("integer")
  id!: number;

  @ManyToOne(() => WindowItem, (item) => item.entries)
  item!: WindowItem;
}

class LocalKey {
  @PrimaryColumn("text", { name: "public_id" })
  id!: string;

  @PrimaryColumn("integer")
  tenant!: number;
}

@Entity()
class WindowComposite {
  @Column(() => LocalKey)
  key!: LocalKey;

  @Column("text")
  label!: string;
}

function range(first: number, last: number) {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

describe("target-centered windows on SQLite", () => {
  let db: DataSource;
  const statements: { sql: string; parameters: unknown[] }[] = [];
  const logger: Logger = {
    logQuery: (sql, parameters) => {
      statements.push({
        sql,
        parameters: Array.isArray(parameters) ? parameters : [],
      });
    },
    logQueryError: () => undefined,
    logQuerySlow: () => undefined,
    logSchemaBuild: () => undefined,
    logMigration: () => undefined,
    log: () => undefined,
  };

  const byId = new CursorPaginator(WindowItem, { orderBy: { id: "ASC" } });
  function scoped() {
    return db
      .getRepository(WindowItem)
      .createQueryBuilder("item")
      .where("item.scope = :__paginator_0", { __paginator_0: "public" })
      .orWhere("item.scope = :__paginator_1", { __paginator_1: "shared" });
  }

  beforeAll(async () => {
    db = await new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [WindowItem, WindowEntry, WindowComposite],
      synchronize: true,
      logging: ["query"],
      logger,
    }).initialize();
    await db.query(`
      WITH RECURSIVE numbers(id) AS
        (VALUES(1) UNION ALL SELECT id + 1 FROM numbers WHERE id < 1001)
      INSERT INTO window_item(id, scope, label, rank)
      SELECT id,
        CASE WHEN id = 1001 THEN 'private' WHEN id % 2 = 0 THEN 'public' ELSE 'shared' END,
        'item-' || id, CASE id % 4 WHEN 3 THEN 10 WHEN 0 THEN 20 END
      FROM numbers
    `);
    await db.query(`
      INSERT INTO window_entry(id, itemId)
      SELECT id * 2, id FROM window_item UNION ALL SELECT id * 2 + 1, id FROM window_item
    `);
  });
  beforeEach(() => {
    statements.length = 0;
  });
  afterAll(async () => {
    await db.destroy();
  });

  it.each([
    {
      target: 900,
      first: 890,
      last: 910,
      hasPrevPage: true,
      hasNextPage: true,
      precedingRead: 11,
    },
    {
      target: 3,
      first: 1,
      last: 13,
      hasPrevPage: false,
      hasNextPage: true,
      precedingRead: 2,
    },
  ])(
    "bounds each key read and hydrates only the joined roots returned around $target",
    async ({
      target,
      first,
      last,
      hasPrevPage,
      hasNextPage,
      precedingRead,
    }) => {
      const qb = scoped()
        .select("item.label")
        .leftJoinAndSelect("item.entries", "entry");
      const original = qb.getQueryAndParameters();
      const parameters = qb.getParameters();
      const page = await byId.paginateAround(qb, {
        target: { id: target },
        limit: 10,
      });
      const ids = range(first, last);
      expect(page).toMatchObject({
        hasPrevPage,
        hasNextPage,
        totalCount: 1000,
      });
      expect(page!.nodes.map((item) => item.label)).toEqual(
        ids.map((id) => `item-${id}`),
      );
      for (const [index, item] of page!.nodes.entries()) {
        expect(item.id).toBeUndefined();
        expect(
          item.entries.map((entry) => entry.id).sort((a, b) => a - b),
        ).toEqual([ids[index] * 2, ids[index] * 2 + 1]);
      }
      expect(qb.getQueryAndParameters()).toEqual(original);
      expect(qb.getParameters()).toEqual(parameters);

      const queries = statements.slice();
      expect(queries).toHaveLength(5);
      expect(queries.some(({ sql }) => /\bOFFSET\b/i.test(sql))).toBe(false);
      const sides = queries.filter(({ sql }) => /\bLIMIT 11\b/.test(sql));
      expect(sides).toHaveLength(2);
      expect(queries.filter(({ sql }) => /COUNT\(/i.test(sql))).toHaveLength(1);

      // Replay the captured reads against this unchanged fixture to inspect the SQL result sets.
      const replay = ({ sql, parameters }: (typeof queries)[number]) =>
        db.query<Record<string, unknown>[]>(sql, parameters);
      expect(queries[0].sql).toMatch(/"item"\."id" = /);
      expect(queries[0].sql).toMatch(/\bLIMIT 1$/);
      const lookupRows = await replay(queries[0]);
      expect(lookupRows).toHaveLength(1);
      expect(Object.values(lookupRows[0])).toContain(target);
      for (const side of sides) {
        const descending = /ORDER BY .+ DESC/.test(side.sql);
        expect(side.sql).toMatch(descending ? /"id" </ : /"id" >/);
        expect(await replay(side)).toHaveLength(
          descending ? precedingRead : 11,
        );
      }
      const hydration = queries.filter(({ sql }) =>
        sql.includes('AS "item_label"'),
      );
      expect(hydration).toHaveLength(1);
      const hydrated = await replay(hydration[0]);
      expect(hydrated).toHaveLength(2 * ids.length);
      expect([...new Set(hydrated.map((row) => row.item_id))]).toEqual(ids);
    },
  );

  it.each([
    { target: 1, first: 1, last: 11, prev: false, next: true },
    { target: 1000, first: 990, last: 1000, prev: true, next: false },
    { target: 11, first: 1, last: 21, prev: false, next: true },
  ])(
    "uses actual lookahead at the edge for target $target",
    async ({ target, first, last, prev, next }) => {
      const page = await byId.paginateAround(scoped().select("item.id"), {
        target: { id: target },
        limit: 10,
        noTotalCount: true,
      });
      expect(page).toEqual({
        nodes: range(first, last).map((id) => ({ id })),
        totalCount: null,
        hasPrevPage: prev,
        hasNextPage: next,
        prevPageCursor: expect.any(String) as unknown,
        nextPageCursor: expect.any(String) as unknown,
      });
      expect(statements).toHaveLength(4);
    },
  );

  it("keeps both outer cursors for an isolated target", async () => {
    const qb = scoped()
      .where("item.scope = :scope", { scope: "private" })
      .select("item.id");
    const page = await byId.paginateAround(qb, {
      target: { id: 1001 },
      limit: 10,
    });
    expect(page).toEqual({
      nodes: [{ id: 1001 }],
      totalCount: 1,
      hasPrevPage: false,
      hasNextPage: false,
      prevPageCursor: expect.any(String) as unknown,
      nextPageCursor: expect.any(String) as unknown,
    });
  });

  it("returns null after just the scoped lookup for deleted, unknown and excluded targets", async () => {
    const repo = db.getRepository(WindowItem);
    await repo.insert({ id: 1002, scope: "public", label: "deleted" });
    await repo.delete(1002);
    const qb = scoped();
    const original = qb.getQueryAndParameters();
    for (const id of [1002, 2000, 1001]) {
      statements.length = 0;
      expect(
        await byId.paginateAround(qb, { target: { id }, limit: 10 }),
      ).toBeNull();
      expect(statements).toHaveLength(1);
      statements.length = 0;
      expect(
        await byId.paginateRawAround(qb, { target: { id }, limit: 10 }),
      ).toBeNull();
      expect(statements).toHaveLength(1);
    }
    expect(qb.getQueryAndParameters()).toEqual(original);
  });

  it.each(["deleted", "excluded"])(
    "returns null when the resolved entity target is %s before hydration",
    async (change) => {
      const repo = db.getRepository(WindowItem);
      await repo.insert({ id: 1003, scope: "shared", label: "transient" });
      const runner = db.createQueryRunner();
      const execute = runner.query.bind(runner);
      const hook = jest
        .spyOn(runner, "query")
        .mockImplementationOnce(async (sql, parameters, structured?: true) => {
          const result: unknown = structured
            ? await execute(sql, parameters, true)
            : await execute(sql, parameters);
          if (change === "deleted") await repo.delete(1003);
          else await repo.update(1003, { scope: "private" });
          return result;
        });
      try {
        statements.length = 0;
        const page = await byId.paginateAround(
          scoped().setQueryRunner(runner),
          { target: { id: 1003 }, limit: 1 },
        );
        expect(page).toBeNull();
        expect(
          statements.filter(({ sql }) => /^SELECT/i.test(sql)),
        ).toHaveLength(4);
        expect(statements.some(({ sql }) => /COUNT\(/i.test(sql))).toBe(false);
      } finally {
        hook.mockRestore();
        await runner.release();
        await repo.delete(1003);
      }
    },
  );

  it("keeps raw rows observed by afterQuery subscribers intact", async () => {
    let observed = 0;
    const subscriber: EntitySubscriberInterface = {
      afterQuery({ rawResults }) {
        if (Array.isArray(rawResults)) {
          for (const row of rawResults as object[]) Object.freeze(row);
          Object.freeze(rawResults);
          observed++;
        }
      },
    };
    db.subscribers.push(subscriber);
    try {
      const query = scoped().select("item.label", "label");
      const options = { limit: 1, noTotalCount: true };
      const first = await byId.paginateRaw(query, options);
      const window = await byId.paginateRawAround(query, {
        ...options,
        target: { id: 3 },
      });
      expect(first.nodes).toEqual([{ label: "item-1" }]);
      expect(window?.nodes).toEqual([
        { label: "item-2" },
        { label: "item-3" },
        { label: "item-4" },
      ]);
      expect(observed).toBe(4);
    } finally {
      db.subscribers.splice(db.subscribers.indexOf(subscriber), 1);
    }
  });

  it("continues both raw outer cursors through mixed directions, ties and NULLs with directional page limits", async () => {
    const paginator = new CursorPaginator(WindowItem, {
      orderBy: { rank: { direction: "ASC", nulls: "FIRST" }, id: "DESC" },
    });
    const qb = scoped()
      .where("item.id <= 8")
      .select("item.label", "__paginator_0");
    type Row = { __paginator_0: string };
    const page = await paginator.paginateRawAround<Row>(qb, {
      target: { id: 1 },
      limit: 1,
      noTotalCount: true,
    });
    const rows = (ids: number[]) =>
      ids.map((id) => ({ __paginator_0: `item-${id}` }));
    expect(page).toMatchObject({
      nodes: rows([2, 1, 7]),
      totalCount: null,
      hasPrevPage: true,
      hasNextPage: true,
    });
    expect(statements).toHaveLength(3);
    const before = await paginator.paginateRaw<Row>(qb, {
      pageCursor: page!.prevPageCursor,
      limit: 2,
    });
    const after = await paginator.paginateRaw<Row>(qb, {
      pageCursor: page!.nextPageCursor,
      limit: 2,
    });
    const end = await paginator.paginateRaw<Row>(qb, {
      pageCursor: after.nextPageCursor,
      limit: 2,
    });
    expect(before.nodes).toEqual(rows([6, 5]));
    expect(before.hasPrevPage).toBe(false);
    expect(after.nodes).toEqual(rows([3, 8]));
    expect(end.nodes).toEqual(rows([4]));
    expect(end.hasNextPage).toBe(false);
  });

  it("returns a to-one raw projection and rejects multiplying raw joins before SQL", async () => {
    const qb = db
      .getRepository(WindowEntry)
      .createQueryBuilder("entry")
      .innerJoin("entry.item", "item")
      .where("item.scope = :scope", { scope: "shared" })
      .select("item.label", "label")
      .addSelect("entry.id", "entry_id");
    const paginator = new CursorPaginator(WindowEntry, {
      orderBy: { id: "DESC" },
    });
    const page = await paginator.paginateRawAround(qb, {
      target: { id: 6 },
      limit: 1,
    });
    expect(page).toMatchObject({
      totalCount: 1000,
      nodes: [
        { label: "item-3", entry_id: 7 },
        { label: "item-3", entry_id: 6 },
        { label: "item-1", entry_id: 3 },
      ],
    });
    expect(statements).toHaveLength(4);
    statements.length = 0;
    await expect(
      byId.paginateRawAround(scoped().leftJoin("item.entries", "entry"), {
        target: { id: 1 },
        limit: 1,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_QUERY" });
    expect(statements).toEqual([]);
  });

  it("uses the complete embedded composite identity even when the projection hides it", async () => {
    const repo = db.getRepository(WindowComposite);
    await repo.insert([
      { key: { tenant: 1, id: "a" }, label: "1a" },
      { key: { tenant: 1, id: "b" }, label: "1b" },
      { key: { tenant: 2, id: "a" }, label: "2a" },
      { key: { tenant: 2, id: "b" }, label: "2b" },
      { key: { tenant: 3, id: "a" }, label: "3a" },
    ]);
    const qb = repo.createQueryBuilder("row").select("row.label");
    const paginator = new CursorPaginator(WindowComposite, {
      orderBy: { "key.tenant": "ASC", "key.id": "DESC" },
    });
    const target = { "key.id": "b", "key.tenant": 2 };
    const page = await paginator.paginateAround(qb, { target, limit: 1 });
    expect(page).toMatchObject({
      nodes: [{ label: "1a" }, { label: "2b" }, { label: "2a" }],
      totalCount: 5,
      hasPrevPage: true,
      hasNextPage: true,
    });
    expect(page!.nodes.map((node) => node.key)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const before = await paginator.paginate(qb, {
      pageCursor: page!.prevPageCursor,
      limit: 1,
    });
    const after = await paginator.paginate(qb, {
      pageCursor: page!.nextPageCursor,
      limit: 1,
    });
    expect(before.nodes).toEqual([{ label: "1b" }]);
    expect(after.nodes).toEqual([{ label: "3a" }]);
    statements.length = 0;
    await expect(
      paginator.paginateAround(qb, { target: { "key.id": "a" }, limit: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_TARGET" });
    expect(statements).toEqual([]);
  });

  it.each([
    { code: "INVALID_LIMIT", params: { target: { id: 1 } } },
    ...[0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null].map(
      (limit) => ({
        code: "INVALID_LIMIT",
        params: { target: { id: 1 }, limit },
      }),
    ),
    ...[
      undefined,
      null,
      [],
      1,
      {},
      { id: "1" },
      { id: null },
      { id: 1, scope: "shared" },
    ].map((target) => ({
      code: "INVALID_TARGET",
      params: { target, limit: 1 },
    })),
    ...[
      { noOppositePageCheck: true },
      { noOppositePageCheck: false },
      { pageCursor: "token" },
    ].map((option) => ({
      code: "INVALID_OPTION",
      params: { target: { id: 1 }, limit: 1, ...option },
    })),
  ])("rejects $code before SQL for $params", async ({ code, params }) => {
    const result: unknown = Reflect.apply(
      byId.paginateAround.bind(byId),
      byId,
      [scoped(), params],
    );
    await expect(result).rejects.toMatchObject({
      name: "PaginationInputError",
      code,
    });
    expect(statements).toEqual([]);
  });
});
