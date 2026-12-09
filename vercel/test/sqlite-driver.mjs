// 测试 / 本地调试用的 SQLite 驱动，实现与 lib/turso.mjs 相同的驱动接口。
// 使用 node:sqlite（Node 22+），因此只能在本地或 CI 使用，不能部署到 Vercel。

import { DatabaseSync } from "node:sqlite";

const QUERY_PATTERN = /^\s*(select|with|pragma)\b/i;

export function createSqliteDriver(file = ":memory:") {
	const sqlite = new DatabaseSync(file);

	function runOne(sql, args = []) {
		const statement = sqlite.prepare(sql);
		const params = args.map((value) => (value === undefined ? null : value));
		if (QUERY_PATTERN.test(sql)) return statement.all(...params);
		statement.run(...params);
		return [];
	}

	return {
		endpoint: `sqlite:${file}`,
		async all(sql, args = []) {
			return runOne(sql, args);
		},
		async run(sql, args = []) {
			runOne(sql, args);
			return { affectedRows: 0 };
		},
		async batchAll(statements) {
			return statements.map((item) => runOne(item.sql, item.args || []));
		},
		async batchRun(statements) {
			for (const item of statements) runOne(item.sql, item.args || []);
		},
		async transactionRun(statements) {
			sqlite.exec("BEGIN IMMEDIATE");
			try {
				for (const item of statements) runOne(item.sql, item.args || []);
				sqlite.exec("COMMIT");
			} catch (err) {
				try {
					sqlite.exec("ROLLBACK");
				} catch {
					// ignore
				}
				throw err;
			}
		},
		async ping() {
			return true;
		},
		close() {
			sqlite.close();
		},
	};
}
