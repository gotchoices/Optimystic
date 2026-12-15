/**
 * Removing a schema (`SchemaManager.removeSchema`, the host-side detach) fires one `schema_removed`
 * event and no per-table one (Quereus 6.3). The module must forget its instances of the schema's tables
 * on it — a detach is not a drop, so the stored rows and catalog record stay — and a table re-declared
 * after the schema is attached again must be built afresh, not refused as already existing.
 */

import { expect } from 'chai';
import { Database } from '@quereus/quereus';
import type { SqlValue } from '@quereus/quereus';
import { MemoryRawStorage } from '@optimystic/db-p2p';
import register from '../dist/plugin.js';
import { queryAll } from './query-helpers.js';
import { blocksOnly } from './storage-helpers.js';

type Plugin = ReturnType<typeof register>;

function createDb(storage: MemoryRawStorage): { db: Database; plugin: Plugin } {
	const db = new Database();
	const plugin = register(db, {
		default_transactor: 'local',
		default_key_network: 'test',
		enable_cache: false,
		storageFactory: () => blocksOnly(storage),
	} as unknown as Record<string, SqlValue>);
	for (const vtable of plugin.vtables) db.registerModule(vtable.name, vtable.module, vtable.auxData);
	for (const func of plugin.functions) db.registerFunction(func.schema);
	for (const type of plugin.types) db.registerType(type.name, type.definition);
	return { db, plugin };
}

const DDL = `create table aux.T (Id integer primary key, Name text) using optimystic('tree://schema-removed/t')`;

describe('a removed schema', function () {
	this.timeout(30_000);

	it('releases its tables, so a re-declare after re-attaching reopens the stored rows', async () => {
		const { db, plugin } = createDb(new MemoryRawStorage());
		try {
			db.schemaManager.addSchema('aux');
			await db.exec(DDL);
			await db.exec(`insert into aux.T (Id, Name) values (1, 'kept')`);

			expect(db.schemaManager.removeSchema('aux'), 'the schema is removed').to.equal(true);
			db.schemaManager.addSchema('aux');

			await db.exec(DDL);
			expect(await queryAll(db, 'select Id, Name from aux.T'), 'a detach keeps the stored rows')
				.to.deep.equal([{ Id: 1, Name: 'kept' }]);
			await db.exec(`insert into aux.T (Id, Name) values (2, 'after')`);
			expect((await queryAll(db, 'select Id from aux.T order by Id')).map(row => row.Id)).to.deep.equal([1, 2]);
		} finally {
			db.close();
			await plugin.dispose();
		}
	});

	it('leaves a same-named table of another schema in place', async () => {
		const { db, plugin } = createDb(new MemoryRawStorage());
		try {
			db.schemaManager.addSchema('aux');
			await db.exec(`create table main.T (Id integer primary key) using optimystic('tree://schema-removed/main')`);
			await db.exec(DDL);
			await db.exec('insert into main.T (Id) values (7)');

			db.schemaManager.removeSchema('aux');

			await db.exec('insert into main.T (Id) values (8)');
			expect((await queryAll(db, 'select Id from main.T order by Id')).map(row => row.Id)).to.deep.equal([7, 8]);
		} finally {
			db.close();
			await plugin.dispose();
		}
	});
});
