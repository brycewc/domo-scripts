/**
 * Clone dataflows within one instance, repointing inputs at cloned datasets.
 *
 * Every dataset ID in id-mappings/<instance>_to_<mapping>.json is rewritten across the
 * dataflow's actions, inputs and triggers. Inputs with no mapping keep reading the original
 * dataset. Outputs are always new datasets: a clone never writes to the source's outputs.
 * Old -> new dataflow and output dataset IDs are added to the same mapping.
 *
 * --relink rebuilds clones that already exist from their source dataflows with the current
 * mapping. Use it after cloning dataflows that read each other's outputs in a cycle, or
 * after cloning more streams, so every clone picks up inputs mapped since it was created.
 *
 * Usage:
 *   node cli.js clone-dataflow --mapping netsuite-sandbox --dataflow-id 123 --name-prefix "SANDBOX | " --paused
 *   node cli.js clone-dataflow --mapping netsuite-sandbox --dataflow-ids 1,2,3 --dry-run
 *   node cli.js clone-dataflow --mapping netsuite-sandbox --dataflow-ids 1,2,3 --relink --unpause
 *   node cli.js clone-dataflow --mapping netsuite-sandbox --retry-errors
 *
 * Options:
 *   --mapping <name>      Mapping file label (required)
 *   --dataflow-id         Single dataflow ID (enables debug logging)
 *   --dataflow-ids        Comma-separated dataflow IDs
 *   --file, -f            CSV with dataflow IDs (default column: "DataFlow ID")
 *   --name-prefix <text>  Prefix for the dataflow and output dataset names
 *   --name-suffix <text>  Suffix for the dataflow and output dataset names
 *   --tags "a,b"          Tags for the clones (default: the source dataflow's tags)
 *   --triggers <mode>     translate (default) or none
 *   --paused / --unpause  Pause or unpause the clones
 *   --relink              Rebuild existing clones instead of skipping them
 *   --dry-run             Show what would change
 *   --retry-errors [file] Retry the failed and unreached items of a run
 */

const argv = require('minimist')(process.argv.slice(2));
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
	rewriteStrings
} = require('../lib');

const COMMAND = 'clone-dataflow';
const SELECTION_FLAGS = [
	'mapping',
	'dataflow-id',
	'dataflow-ids',
	'file',
	'f',
	'column',
	'c',
	'filter-column',
	'filter-value',
	'name-prefix',
	'name-suffix',
	'tags',
	'triggers',
	'paused',
	'unpause',
	'relink',
	'dry-run'
];

const HELP_TEXT = `Usage: node cli.js clone-dataflow --mapping <name> [options]

Clone dataflows within the current instance. Every dataset ID in
id-mappings/<instance>_to_<mapping>.json (written by clone-stream and by this
command) is swapped in across the dataflow's inputs, tiles and triggers;
unmapped inputs keep reading the original dataset. Outputs are always new
datasets, never the source dataflow's outputs.

Required:
  --mapping <name>      Mapping file label, shared with clone-stream

ID source (one of):
  --dataflow-id <id>    Single dataflow ID (enables debug logging)
  --dataflow-ids <a,b>  Comma-separated dataflow IDs, cloned in this order
  --file, -f <path>     CSV with dataflow IDs (default column: "DataFlow ID")
  --column, -c <name>   CSV column with dataflow IDs
  --filter-column <c>   Filter CSV rows by column
  --filter-value <v>    Required value for --filter-column

Options:
  --name-prefix <text>  Prefix for the dataflow and output dataset names
  --name-suffix <text>  Suffix for the dataflow and output dataset names
  --tags "a,b"          Tags for the clones (default: copy the source's tags)
  --triggers <mode>     translate (default): keep the source triggers with mapped
                        datasets swapped in. none: no triggers
  --paused              Create (or, with --relink, set) the clones paused
  --unpause             With --relink, unpause the clones
  --relink              Rebuild clones that already exist from their source
                        dataflow with the current mapping, instead of skipping
                        them. Needed for dataflows that read each other in a cycle
  --dry-run             Show inputs, outputs and triggers without saving

Retrying an earlier run (reuses the log's options):
  --retry-errors [file] Retry the failed and unreached items of a run (default: the latest run log)
  --max-age <hours>     Allow a source log older than 24 hours
  --yes, -y             Skip the confirmation prompt`;

const STRIP_FIELDS = [
	'id',
	'dapDataFlowId',
	'responsibleUserId',
	'runState',
	'lastExecution',
	'created',
	'modified',
	'executionCount',
	'executionSuccessCount',
	'hydrationState',
	'onboardFlowVersion',
	'numInputs',
	'numOutputs',
	'deleted',
	'abandoned',
	'triggeredByInput'
];

function datasetPairs(mapping) {
	return mapping.data.datasets
		.filter((e) => e.oldId && e.newId && String(e.oldId) !== String(e.newId))
		.map((e) => [String(e.oldId), String(e.newId)]);
}

const publishActions = (flow) => (flow.actions || []).filter((a) => a.type === 'PublishToVault');
const loadActions = (flow) => (flow.actions || []).filter((a) => a.type === 'LoadFromVault');

function triggerDatasetIds(flow) {
	const ids = [];
	for (const t of (flow.triggerSettings && flow.triggerSettings.triggers) || []) {
		for (const e of t.triggerEvents || []) if (e.datasetId) ids.push(e.datasetId);
	}
	return ids;
}

// Outputs already in the mapping keep their clone; the rest lose their ID so the save creates them.
function buildBody(source, mapping, opts) {
	const sourceOutputIds = new Set(publishActions(source).map((a) => a.dataSource && a.dataSource.guid));
	const pairs = datasetPairs(mapping);
	const rewritten = rewriteStrings(
		{ actions: source.actions, inputs: source.inputs, triggerSettings: source.triggerSettings },
		pairs
	);

	const body = JSON.parse(JSON.stringify(source));
	for (const field of STRIP_FIELDS) delete body[field];
	body.actions = rewritten.value.actions;
	body.inputs = rewritten.value.inputs;
	body.triggerSettings = opts.triggers === 'none' ? null : rewritten.value.triggerSettings;
	body.name = `${opts.namePrefix}${source.name}${opts.nameSuffix}`;
	if (opts.tags) body.tags = opts.tags;

	const sourcePublish = Object.fromEntries(publishActions(source).map((a) => [a.id, a]));
	const outputs = [];
	for (const action of publishActions(body)) {
		const original = sourcePublish[action.id];
		const originalGuid = original && original.dataSource && original.dataSource.guid;
		const name = `${opts.namePrefix}${(original && original.dataSource && original.dataSource.name) || action.name}${opts.nameSuffix}`;
		const cloneGuid = idMapping.translate(mapping, 'datasets', originalGuid);
		action.name = name;
		action.dataSource = { ...action.dataSource, name };
		if (cloneGuid && !sourceOutputIds.has(String(cloneGuid))) {
			action.dataSource.guid = String(cloneGuid);
			outputs.push({ dataSourceId: String(cloneGuid), dataSourceName: name, versionChainType: action.versionChainType || 'REPLACE' });
		} else {
			delete action.dataSource.guid;
		}
	}
	body.outputs = outputs;

	// A clone must never publish to one of the source dataflow's outputs.
	for (const action of publishActions(body)) {
		if (action.dataSource.guid && sourceOutputIds.has(action.dataSource.guid)) {
			throw new Error(`Refusing to save: output tile "${action.name}" still points at source output ${action.dataSource.guid}`);
		}
	}

	const translated = new Map(pairs);
	const inputs = loadActions(source).map((a) => ({
		name: a.name,
		sourceId: a.dataSourceId,
		cloneId: translated.get(String(a.dataSourceId)) || null,
		selfOutput: sourceOutputIds.has(a.dataSourceId)
	}));
	const triggers = triggerDatasetIds(source).map((id) => ({ sourceId: id, cloneId: translated.get(String(id)) || null }));
	return { body, inputs, triggers };
}

function printPlan(inputs, triggers, body, opts) {
	for (const input of inputs) {
		if (input.cloneId) console.log(`  Input   ${input.sourceId} => ${input.cloneId}  ${input.name}`);
		else console.log(`  Input   ${input.sourceId} (unmapped, reads original)  ${input.name}`);
	}
	for (const action of publishActions(body)) {
		console.log(`  Output  ${action.dataSource.guid || '(new dataset)'}  ${action.dataSource.name}`);
	}
	if (opts.triggers === 'none') console.log('  Triggers: none');
	for (const t of triggers) {
		console.log(`  Trigger ${t.sourceId}${t.cloneId ? ` => ${t.cloneId}` : ' (unmapped, original dataset)'}`);
	}
}

function recordOutputs(mapping, source, saved) {
	const savedById = Object.fromEntries(publishActions(saved).map((a) => [a.id, a]));
	const recorded = [];
	for (const action of publishActions(source)) {
		const clone = savedById[action.id];
		const oldId = action.dataSource && action.dataSource.guid;
		const newId = clone && clone.dataSource && clone.dataSource.guid;
		if (!oldId || !newId) continue;
		idMapping.recordMapping(mapping, 'datasets', { name: action.dataSource.name || action.name, oldId, newId });
		recorded.push({ oldId, newId });
	}
	return recorded;
}

async function saveClone(source, mapping, opts, cloneId) {
	const { body, inputs, triggers } = buildBody(source, mapping, opts);
	if (cloneId == null) {
		const created = await api.post('/dataprocessing/v1/dataflows', body);
		return { saved: created, inputs, triggers, created: true };
	}
	const current = await api.get(`/dataprocessing/v1/dataflows/${cloneId}`);
	const update = {
		...current,
		actions: body.actions,
		inputs: body.inputs,
		outputs: body.outputs,
		triggerSettings: body.triggerSettings,
		gui: body.gui,
		engineProperties: body.engineProperties,
		settings: body.settings,
		name: body.name,
		tags: body.tags,
		paused: opts.paused ? true : opts.unpause ? false : current.paused,
		onboardFlowVersion: {
			...current.onboardFlowVersion,
			description: `Relinked to ${opts.mappingName} clones from dataflow ${source.id}`
		}
	};
	const saved = await api.put(`/dataprocessing/v1/dataflows/${cloneId}`, update);
	return { saved: saved || (await api.get(`/dataprocessing/v1/dataflows/${cloneId}`)), inputs, triggers, created: false };
}

async function main() {
	showHelp(argv, HELP_TEXT);

	const retrySource = loadSource(COMMAND, argv, {
		selectionFlags: SELECTION_FLAGS,
		modes: ['retry-errors'],
		toEntries: (row) => (row.sourceDataflowId == null ? null : String(row.sourceDataflowId))
	});
	const meta = retrySource ? retrySource.meta : null;

	const mappingName = meta ? meta.mapping : argv.mapping;
	if (!mappingName) {
		console.error('Error: --mapping is required. Run with --help for usage.');
		process.exit(1);
	}

	let dataflowIds;
	let debugMode = false;
	if (retrySource) {
		dataflowIds = retrySource.entries;
	} else {
		({ ids: dataflowIds, debugMode } = resolveIds(argv, { name: 'dataflow', columnDefault: 'DataFlow ID' }));
	}

	const opts = meta
		? { ...meta.options, mappingName }
		: {
				mappingName,
				namePrefix: argv['name-prefix'] || '',
				nameSuffix: argv['name-suffix'] || '',
				tags: argv.tags != null ? String(argv.tags).split(',').map((t) => t.trim()).filter(Boolean) : null,
				triggers: argv.triggers || 'translate',
				paused: Boolean(argv.paused),
				unpause: Boolean(argv.unpause),
				relink: Boolean(argv.relink)
			};
	if (!['translate', 'none'].includes(opts.triggers)) {
		console.error(`Error: --triggers must be translate or none, got "${opts.triggers}".`);
		process.exit(1);
	}
	if (opts.paused && opts.unpause) {
		console.error('Error: --paused and --unpause cannot be used together.');
		process.exit(1);
	}

	const dryRun = Boolean(argv['dry-run']);
	const mapping = idMapping.loadMapping(config.env || config.instance, mappingName);

	const { mappingName: _omit, ...loggedOptions } = opts;
	const logger = createLogger(COMMAND, {
		debugMode,
		dryRun,
		source: retrySource,
		runMeta: { mapping: mappingName, options: loggedOptions }
	});

	console.log('Clone DataFlow');
	console.log('==============');
	console.log(`Instance:   ${config.instance}`);
	console.log(`Mapping:    ${mapping.file} (${datasetPairs(mapping).length} dataset mappings)`);
	console.log(`DataFlows:  ${dataflowIds.length}`);
	console.log(`Existing:   ${opts.relink ? 'relink' : 'skip'}`);
	console.log(`Triggers:   ${opts.triggers}`);
	if (opts.paused) console.log('Paused:     yes');
	if (opts.unpause) console.log('Unpause:    yes');
	if (opts.namePrefix || opts.nameSuffix) console.log(`Names:      "${opts.namePrefix}<name>${opts.nameSuffix}"`);
	if (dryRun) console.log('DRY RUN (nothing is saved)');
	console.log();

	if (retrySource) {
		printSource(retrySource);
		if (dataflowIds.length === 0) {
			console.log('The source log has nothing left to retry.');
			process.exit(0);
		}
		if (!(await confirmSource(`Retry ${dataflowIds.length} dataflow(s)? (yes/no): `, argv))) {
			console.log('Cancelled.');
			process.exit(0);
		}
	}
	logger.beginExecution(
		dataflowIds.map((sourceDataflowId) => ({ sourceDataflowId })),
		(entry) => String(entry.sourceDataflowId)
	);

	let createdCount = 0;
	let relinkedCount = 0;
	let skippedCount = 0;
	let errorCount = 0;

	for (let i = 0; i < dataflowIds.length; i++) {
		const sourceDataflowId = String(dataflowIds[i]);
		console.log(`[${i + 1}/${dataflowIds.length}] DataFlow ${sourceDataflowId}`);

		const existing = idMapping.translate(mapping, 'dataflows', sourceDataflowId);
		if (existing != null && !opts.relink) {
			console.log(`  Skipped: already cloned as dataflow ${existing} (pass --relink to rebuild it)`);
			logger.addResult({ sourceDataflowId, cloneDataflowId: existing, status: 'skipped', reason: 'already-cloned' });
			skippedCount++;
			continue;
		}

		try {
			const source = await api.get(`/dataprocessing/v1/dataflows/${sourceDataflowId}`);
			if (String(source.id) === String(existing)) throw new Error('Mapping points the dataflow at itself');
			console.log(`  Source: ${source.name} (${source.databaseType})`);

			if (dryRun) {
				const { body, inputs, triggers } = buildBody(source, mapping, opts);
				printPlan(inputs, triggers, body, opts);
				console.log(`  [DRY RUN] Would ${existing != null ? `update dataflow ${existing}` : 'create'} "${body.name}"`);
				logger.addResult({
					sourceDataflowId,
					cloneDataflowId: existing,
					name: body.name,
					inputs,
					triggers,
					status: 'dry-run'
				});
				if (debugMode) logger.writeDebugLog(sourceDataflowId, { source, body });
				continue;
			}

			let result = await saveClone(source, mapping, opts, existing);
			const cloneId = result.saved.id;
			idMapping.recordMapping(mapping, 'dataflows', { name: source.name, oldId: source.id, newId: cloneId });
			const outputs = recordOutputs(mapping, source, result.saved);
			idMapping.saveMapping(mapping);

			// The create ignores `paused`, and a dataflow that reads its own output only learns the
			// clone's output ID after the first save, so both need a second save.
			if (result.created && (opts.paused || result.inputs.some((input) => input.selfOutput))) {
				result = { ...(await saveClone(source, mapping, opts, cloneId)), created: true };
			}

			printPlan(result.inputs, result.triggers, result.saved, opts);
			console.log(`  ✓ ${result.created ? 'Created' : 'Relinked'} dataflow ${cloneId} -> ${config.instanceUrl}/datacenter/dataflows/${cloneId}/details`);
			logger.addResult({
				sourceDataflowId,
				cloneDataflowId: cloneId,
				name: result.saved.name,
				outputs,
				unmappedInputs: result.inputs.filter((x) => !x.cloneId && !x.selfOutput).map((x) => x.sourceId),
				status: result.created ? 'created' : 'relinked'
			});
			if (debugMode) logger.writeDebugLog(sourceDataflowId, { source, saved: result.saved });
			if (result.created) createdCount++;
			else relinkedCount++;
		} catch (err) {
			console.error(`  ✗ ${err.message}`);
			logger.addResult({ sourceDataflowId, status: 'error', error: err.message });
			errorCount++;
		}

		if (i < dataflowIds.length - 1) await new Promise((r) => setTimeout(r, 200));
	}

	console.log('\n=== Summary ===');
	console.log(`Total:     ${dataflowIds.length}`);
	console.log(`Created:   ${createdCount}`);
	console.log(`Relinked:  ${relinkedCount}`);
	console.log(`Skipped:   ${skippedCount}`);
	console.log(`Errors:    ${errorCount}`);

	logger.writeRunLog({
		total: dataflowIds.length,
		created: createdCount,
		relinked: relinkedCount,
		skipped: skippedCount,
		errors: errorCount
	});

	if (errorCount > 0) {
		if (!dryRun) console.error(`\nSome dataflows failed. Run "node cli.js ${COMMAND} --retry-errors" to retry them.`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error('Error:', err.message || err);
	process.exit(1);
});
