/**
 * Clone streams within one instance, swapping the account (e.g. prod -> sandbox credentials).
 *
 * Each clone gets a new input dataset. Old -> new stream and dataset IDs are recorded in
 * id-mappings/<instance>_to_<mapping>.json, which clone-dataflow reads to repoint dataflow
 * inputs. Every dataset ID already in that mapping is rewritten wherever it appears in the
 * stream body, so a writeback stream cloned after its input dataflow points at the clone.
 *
 * Usage:
 *   node cli.js clone-stream --mapping netsuite-sandbox --stream-id 12345 --name-prefix "SANDBOX | "
 *   node cli.js clone-stream --mapping netsuite-sandbox --stream-ids 1,2,3 --account-id 15331
 *   node cli.js clone-stream --mapping netsuite-sandbox --file streams.csv --schedule manual --dry-run
 *   node cli.js clone-stream --mapping netsuite-sandbox --retry-errors
 *
 * Options:
 *   --mapping <name>      Mapping file label (required)
 *   --stream-id           Single stream ID (enables debug logging)
 *   --stream-ids          Comma-separated stream IDs
 *   --file, -f            CSV with stream IDs (default column: "Stream ID")
 *   --account-id <id>     Account for every clone (default: the mapping's "accounts" entry)
 *   --name-prefix <text>  Prefix for the new dataset names
 *   --name-suffix <text>  Suffix for the new dataset names
 *   --dataset-name <name> Exact dataset name (single stream only)
 *   --replace "a=>b"      Extra literal replacement in the stream body (repeatable)
 *   --schedule <mode>     keep (default) or manual
 *   --run                 Run each new stream once after creating it
 *   --allow-same-account  Allow a clone to use the source stream's own account
 *   --no-prompt           Fail unmapped accounts instead of prompting
 *   --dry-run             Show what would be created
 *   --retry-errors [file] Retry the failed and unreached items of a run
 */

const argv = require('minimist')(process.argv.slice(2), { string: ['replace'] });
const {
	api,
	config,
	resolveIds,
	createLogger,
	loadSource,
	printSource,
	confirmSource,
	showHelp,
	idMapping,
	rewriteStrings,
	buildStreamCreateBody,
	copyWebformData,
	isWebform,
	setManualSchedule
} = require('../lib');

const COMMAND = 'clone-stream';
const SELECTION_FLAGS = [
	'mapping',
	'stream-id',
	'stream-ids',
	'file',
	'f',
	'column',
	'c',
	'filter-column',
	'filter-value',
	'account-id',
	'name-prefix',
	'name-suffix',
	'dataset-name',
	'replace',
	'schedule',
	'run',
	'allow-same-account',
	'dry-run'
];

const HELP_TEXT = `Usage: node cli.js clone-stream --mapping <name> [options]

Clone streams within the current instance, swapping in another account (for
example prod credentials -> sandbox credentials). Each clone gets a new input
dataset; old->new IDs are saved to id-mappings/<instance>_to_<mapping>.json.
Dataset IDs already in that mapping are rewritten everywhere in the stream body
(writeback input datasets, column mappings), so clone upstream dataflows first.

Required:
  --mapping <name>      Mapping file label, shared with clone-dataflow

ID source (one of):
  --stream-id <id>      Single stream ID (enables debug logging)
  --stream-ids <a,b,c>  Comma-separated stream IDs
  --file, -f <path>     CSV with stream IDs (default column: "Stream ID")
  --column, -c <name>   CSV column with stream IDs
  --filter-column <c>   Filter CSV rows by column
  --filter-value <v>    Required value for --filter-column

Options:
  --account-id <id>     Account for every clone. Default: the source account's
                        entry under "accounts" in the mapping (prompted if missing)
  --name-prefix <text>  Prefix for new dataset names (e.g. "SANDBOX | ")
  --name-suffix <text>  Suffix for new dataset names
  --dataset-name <name> Exact name for the new dataset (single stream only)
  --replace "a=>b"      Extra literal string replacement in the stream body, such
                        as a hostname. Repeatable
  --schedule <mode>     keep (default) or manual. Domo still runs a new stream
                        once when it is created, so clone a writeback only
                        while its input dataset is empty or already correct
  --run                 Run each new stream once after it is created, unless
                        that first run is already in progress
  --allow-same-account  Allow a clone to keep the source stream's account
  --no-prompt           Fail unmapped accounts instead of prompting
  --dry-run             Show what would be created without creating anything

Retrying an earlier run (reuses the log's options; cloned streams are skipped):
  --retry-errors [file] Retry the failed and unreached items of a run (default: the latest run log)
  --max-age <hours>     Allow a source log older than 24 hours
  --yes, -y             Skip the confirmation prompt`;

function parseReplacements(values) {
	const list = values == null ? [] : Array.isArray(values) ? values : [values];
	return list.map((pair) => {
		const i = pair.indexOf('=>');
		if (i <= 0) throw new Error(`--replace expects "old=>new", got "${pair}"`);
		return [pair.slice(0, i), pair.slice(i + 2)];
	});
}

// Domo refuses to create streams on the legacy Salesforce connector, so clones move to the advanced one.
const LEGACY_SALESFORCE = 'com.domo.connector.salesforce';
const ADVANCED_SALESFORCE = 'com.domo.connector.salesforce.advanced';
const SALESFORCE_SELECTION_KEYS = [
	'filterByDate',
	'dateFormat',
	'automatic',
	'publishStatus',
	'resetSchema',
	'sinceLastSuccessfulRun',
	'recordType',
	'columnName'
];
const SALESFORCE_KEPT_KEYS = new Set([
	'updatemode.mode',
	'updatemode.upsertKeys',
	'updatemode.mergeChoice',
	'retry.retryNumber',
	'retry.retryInterval',
	'retry.retryUnit',
	'_description_',
	'cloud',
	'schedule.type',
	'schedule.interval',
	'schedule.timezone',
	'schedule.at'
]);

let advancedSalesforceVersion = null;
async function currentConnectorVersion(connectorId) {
	const connector = await api.get(`/data/v1/connectors/${connectorId}`);
	return `${connector.version.major}.${connector.version.minor}`;
}

async function upgradeLegacySalesforce(body) {
	if (!body.transport || body.transport.description !== LEGACY_SALESFORCE) return false;
	advancedSalesforceVersion = advancedSalesforceVersion || (await currentConnectorVersion(ADVANCED_SALESFORCE));
	const config = Object.fromEntries((body.configuration || []).map((c) => [c.name, c.value]));
	// Discovery-mode streams keep a stale `query` around; their real selection is tableName + columns.
	if (config.queryType === 'discovery') {
		if (!config.tableName || !config.columns) throw new Error('Legacy Salesforce discovery stream has no tableName/columns to build a query from');
		config.query = `SELECT ${config.columns.split(',').join(', ')} FROM ${config.tableName}`;
	}
	if (!config.query) throw new Error('Legacy Salesforce stream has no SOQL query to carry over to the advanced connector');
	if (config.filterByDate && config.filterByDate !== 'none') {
		throw new Error(`Legacy Salesforce stream filters by date (${config.filterByDate}); convert it by hand`);
	}
	const selection = { useValueForDate: 'true', apiOptions: 'rest' };
	for (const key of SALESFORCE_SELECTION_KEYS) if (config[key] != null) selection[key] = config[key];
	selection.queryType = 'query';
	selection.query = config.query;
	body.configuration = (body.configuration || [])
		.filter((c) => SALESFORCE_KEPT_KEYS.has(c.name))
		.concat([{ category: 'METADATA', name: 'selection', type: 'string', value: JSON.stringify(selection) }]);
	body.transport = { type: 'CONNECTOR', description: ADVANCED_SALESFORCE, version: advancedSalesforceVersion };
	return true;
}

function datasetPairs(mapping) {
	return mapping.data.datasets
		.filter((e) => e.oldId && e.newId && String(e.oldId) !== String(e.newId))
		.map((e) => [String(e.oldId), String(e.newId)]);
}

async function resolveAccount(source, mapping, opts) {
	if (!source.account || source.account.id == null) return null;
	if (opts.accountId != null) return String(opts.accountId);
	const name = source.account.displayName || source.account.name || null;
	const mapped = opts.allowPrompt
		? await idMapping.resolveOrPrompt(mapping, 'accounts', source.account.id, {
				name,
				sourceLabel: 'source stream',
				targetLabel: 'the clone'
			})
		: idMapping.translate(mapping, 'accounts', source.account.id);
	if (mapped == null) {
		throw new Error(`No account mapping for account ${source.account.id}${name ? ` (${name})` : ''} in ${mapping.file}`);
	}
	return String(mapped);
}

async function main() {
	showHelp(argv, HELP_TEXT);

	const retrySource = loadSource(COMMAND, argv, {
		selectionFlags: SELECTION_FLAGS,
		modes: ['retry-errors'],
		toEntries: (row) => (row.sourceStreamId == null ? null : String(row.sourceStreamId))
	});
	const meta = retrySource ? retrySource.meta : null;

	const mappingName = meta ? meta.mapping : argv.mapping;
	if (!mappingName) {
		console.error('Error: --mapping is required. Run with --help for usage.');
		process.exit(1);
	}

	let streamIds;
	let debugMode = false;
	if (retrySource) {
		streamIds = retrySource.entries;
	} else {
		({ ids: streamIds, debugMode } = resolveIds(argv, { name: 'stream', columnDefault: 'Stream ID' }));
	}

	const opts = meta
		? {
				accountId: meta.accountId,
				namePrefix: meta.namePrefix || '',
				nameSuffix: meta.nameSuffix || '',
				datasetName: meta.datasetName || null,
				replacements: meta.replacements || [],
				schedule: meta.schedule || 'keep',
				run: Boolean(meta.run),
				allowSameAccount: Boolean(meta.allowSameAccount)
			}
		: {
				accountId: argv['account-id'] != null ? String(argv['account-id']) : null,
				namePrefix: argv['name-prefix'] || '',
				nameSuffix: argv['name-suffix'] || '',
				datasetName: argv['dataset-name'] || null,
				replacements: parseReplacements(argv.replace),
				schedule: argv.schedule || 'keep',
				run: Boolean(argv.run),
				allowSameAccount: Boolean(argv['allow-same-account'])
			};
	if (!['keep', 'manual'].includes(opts.schedule)) {
		console.error(`Error: --schedule must be keep or manual, got "${opts.schedule}".`);
		process.exit(1);
	}
	if (opts.datasetName && streamIds.length > 1) {
		console.error('Error: --dataset-name only works with a single stream.');
		process.exit(1);
	}

	const dryRun = Boolean(argv['dry-run']);
	const noPrompt = argv.prompt === false || Boolean(argv['no-prompt']);
	opts.allowPrompt = !noPrompt && !dryRun;

	const mapping = idMapping.loadMapping(config.env || config.instance, mappingName);

	const logger = createLogger(COMMAND, {
		debugMode,
		dryRun,
		source: retrySource,
		runMeta: {
			mapping: mappingName,
			accountId: opts.accountId,
			namePrefix: opts.namePrefix,
			nameSuffix: opts.nameSuffix,
			datasetName: opts.datasetName,
			replacements: opts.replacements,
			schedule: opts.schedule,
			run: opts.run,
			allowSameAccount: opts.allowSameAccount
		}
	});

	console.log('Clone Stream');
	console.log('============');
	console.log(`Instance:  ${config.instance}`);
	console.log(`Mapping:   ${mapping.file}`);
	console.log(`Streams:   ${streamIds.length}`);
	if (opts.accountId) console.log(`Account:   ${opts.accountId} (all clones)`);
	console.log(`Schedule:  ${opts.schedule}`);
	if (opts.namePrefix || opts.nameSuffix) console.log(`Names:     "${opts.namePrefix}<name>${opts.nameSuffix}"`);
	for (const [a, b] of opts.replacements) console.log(`Replace:   ${a} => ${b}`);
	if (dryRun) console.log('DRY RUN (nothing is created and the mapping is not saved)');
	console.log();

	if (retrySource) {
		printSource(retrySource);
		if (streamIds.length === 0) {
			console.log('The source log has nothing left to retry.');
			process.exit(0);
		}
		if (!(await confirmSource(`Retry cloning ${streamIds.length} stream(s)? (yes/no): `, argv))) {
			console.log('Cancelled.');
			process.exit(0);
		}
	}
	logger.beginExecution(
		streamIds.map((sourceStreamId) => ({ sourceStreamId })),
		(entry) => String(entry.sourceStreamId)
	);

	let createdCount = 0;
	let skippedCount = 0;
	let errorCount = 0;

	for (let i = 0; i < streamIds.length; i++) {
		const sourceStreamId = String(streamIds[i]);
		console.log(`[${i + 1}/${streamIds.length}] Stream ${sourceStreamId}`);

		const existing = idMapping.translate(mapping, 'streams', sourceStreamId);
		if (existing != null) {
			console.log(`  Skipped: already cloned as stream ${existing}`);
			logger.addResult({ sourceStreamId, targetStreamId: existing, status: 'skipped', reason: 'already-cloned' });
			skippedCount++;
			continue;
		}

		try {
			const source = await api.get(`/data/v1/streams/${sourceStreamId}?fields=all`);
			const sourceDatasetId = source.dataSource && source.dataSource.id;
			const sourceName = (source.dataSource && source.dataSource.name) || `Stream ${sourceStreamId}`;
			const sourceAccountId = source.account && source.account.id != null ? String(source.account.id) : null;
			console.log(`  Source: ${sourceName} (${sourceDatasetId}), provider ${source.dataProvider && source.dataProvider.key}`);

			const accountId = await resolveAccount(source, mapping, opts);
			if (accountId != null && accountId === sourceAccountId && !opts.allowSameAccount) {
				throw new Error(`Account ${accountId} is the source stream's own account. Pass --allow-same-account if that is intended.`);
			}

			const datasetName = opts.datasetName || `${opts.namePrefix}${sourceName}${opts.nameSuffix}`;
			let body = buildStreamCreateBody(source, { accountId, datasetName });
			if (opts.schedule === 'manual') setManualSchedule(body);
			if (await upgradeLegacySalesforce(body)) console.log(`  Moved from the legacy Salesforce connector to ${ADVANCED_SALESFORCE}`);

			const rewritten = rewriteStrings(body, [...datasetPairs(mapping), ...opts.replacements]);
			body = rewritten.value;
			body.dataSource.name = datasetName;
			for (const hit of rewritten.hits) console.log(`  Rewrote ${hit.count}x ${hit.source} => ${hit.target}`);

			console.log(`  Account: ${sourceAccountId ?? 'none'} => ${accountId ?? 'none'}`);
			console.log(`  New dataset name: ${datasetName}`);

			const resultBase = {
				sourceStreamId,
				sourceDatasetId,
				sourceAccountId,
				targetAccountId: accountId,
				datasetName,
				rewrites: rewritten.hits
			};

			if (dryRun) {
				console.log('  [DRY RUN] Would POST /data/v1/streams');
				logger.addResult({ ...resultBase, status: 'dry-run' });
				if (debugMode) logger.writeDebugLog(sourceStreamId, { source, body });
				continue;
			}

			const created = await api.post('/data/v1/streams', body);
			const newDatasetId = created.dataSource && created.dataSource.id;
			console.log(`  ✓ Created stream ${created.id} -> ${config.instanceUrl}/datasources/${newDatasetId}/details/overview`);

			idMapping.recordMapping(mapping, 'streams', { name: sourceName, oldId: source.id, newId: created.id });
			idMapping.recordMapping(mapping, 'datasets', { name: sourceName, oldId: sourceDatasetId, newId: newDatasetId });
			idMapping.saveMapping(mapping);

			let webformRows;
			if (isWebform(source)) {
				webformRows = await copyWebformData(api, api, sourceDatasetId, created.id, datasetName);
				console.log(`  ✓ Copied ${webformRows} webform row(s)`);
			}

			let executionId;
			if (opts.run) {
				const current = await api.get(`/data/v1/streams/${created.id}?fields=currentExecution`);
				if (current && current.currentExecution) {
					executionId = current.currentExecution.executionId;
					console.log(`  Execution ${executionId} already started on create`);
				} else {
					const execution = await api.post(`/data/v1/streams/${created.id}/executions`, {});
					executionId = execution && execution.executionId;
					console.log(`  ✓ Started execution ${executionId}`);
				}
			}

			logger.addResult({
				...resultBase,
				targetStreamId: created.id,
				targetDatasetId: newDatasetId,
				webformRows,
				executionId,
				status: 'created'
			});
			if (debugMode) logger.writeDebugLog(sourceStreamId, { source, body, created });
			createdCount++;
		} catch (err) {
			console.error(`  ✗ ${err.message}`);
			logger.addResult({ sourceStreamId, status: 'error', error: err.message });
			errorCount++;
		}

		if (i < streamIds.length - 1) await new Promise((r) => setTimeout(r, 200));
	}

	console.log('\n=== Summary ===');
	console.log(`Total:    ${streamIds.length}`);
	console.log(`Created:  ${createdCount}`);
	console.log(`Skipped:  ${skippedCount}`);
	console.log(`Errors:   ${errorCount}`);

	logger.writeRunLog({ total: streamIds.length, created: createdCount, skipped: skippedCount, errors: errorCount });

	if (errorCount > 0) {
		if (!dryRun) console.error(`\nSome streams failed. Run "node cli.js ${COMMAND} --retry-errors" to retry them.`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error('Error:', err.message || err);
	process.exit(1);
});
