#!/usr/bin/env node
// After a theft of the witness's signing key: which batches in the store are the job's own?
// OPERATOR_RUNBOOK.md section 12 says when to run it and what it can't show. Reads only.
//   node scripts/witness-batch-check.mjs --since <time before the theft, ISO> --key <public half of the stolen key, hex>
// Exit 0: every batch passes. 1: one doesn't, or a receipt is dated wrong. 2: it could not be checked.
// --local reads the store of a local `wrangler dev` instead.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkBatches } from './witness-batch-check-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
const { values: o } = parseArgs({ options: { since: { type: 'string' }, key: { type: 'string' }, local: { type: 'boolean' } } });

function query(sql) {
	const r = spawnSync(process.execPath, [o.local ? wrangler : join(here, 'wrangler-guarded.mjs'), 'd1', 'execute', 'chirindo_witness', o.local ? '--local' : '--remote', '--json', '--command', sql], { cwd: join(here, '..'), encoding: 'utf8', maxBuffer: 1 << 28 });
	try { return JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0].results; } catch { throw new Error(`the store could not be read:\n${r.stderr}${r.stdout}`); }
}

try {
	const since = new Date(o.since ?? '');
	if (Number.isNaN(since.getTime()) || !/^[0-9a-f]{64}$/.test(o.key ?? '')) throw new Error('usage: --since <ISO time> --key <64 hex>');
	const columns = 'batch, statement, statement_sha256, through_rowid, created_at';
	const none = { batch: 0, statement_sha256: '', through_rowid: 0, created_at: '' };
	// The last two batches from before the theft: one to start from, one to say where its receipts begin.
	const [start = none, earlier = none] = query(`SELECT ${columns} FROM witness_anchors WHERE created_at < '${since.toISOString()}' ORDER BY batch DESC LIMIT 2`);
	const batches = [start];
	for (let page; !page || page.length === 200;) batches.push(...(page = query(`SELECT ${columns} FROM witness_anchors WHERE batch > ${batches.at(-1).batch} ORDER BY batch LIMIT 200`)));
	const receipts = [];
	for (let page; !page || page.length === 1000;) {
		receipts.push(...(page = query(`SELECT c.rowid AS id, c.receipt_json, l.batch, l.leaf_index FROM witness_checkpoints AS c LEFT JOIN witness_anchor_leaves AS l ON l.checkpoint_sha256 = c.checkpoint_sha256 WHERE c.rowid > ${receipts.at(-1)?.id ?? earlier.through_rowid} ORDER BY c.rowid LIMIT 1000`)));
	}
	const { last, fault, backdated } = await checkBatches({ batches, receipts, key: o.key });
	const newest = batches.at(-1).batch;
	console.log(`Batches ${start.batch + 1} to ${newest} and ${receipts.length} receipts were compared, starting from batch ${start.batch} of ${start.created_at || 'nothing'}.`);
	if (fault) console.log(`Batch ${fault.batch} DOES NOT PASS: ${fault.why}. The last one that passes is ${last}.`);
	for (const r of backdated) console.log(`DATED WRONG: a receipt of ${r.received_at} (${r.kid}/${r.session_id}, count ${r.count}, ${r.batch === null ? 'no batch yet' : `batch ${r.batch}`}) was stored after later ones.`);
	if (!fault && !backdated.length) console.log(`All pass. The newest is ${newest}: "last_batch":"${newest}"`);
	process.exitCode = fault || backdated.length ? 1 : 0;
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exitCode = 2;
}
