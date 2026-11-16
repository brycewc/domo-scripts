/**
 * Bulk add Domo dataset tags
 *
 * Three ways to pick datasets:
 *   1) CSV file: reads dataset IDs from a CSV column, then tags all of them
 *   2) Owner ID: fetches every dataset owned by a user, then tags all of them
 *   3) Replace mode only: with no --file/--owner-id, every dataset carrying the old tag
 *
 * With --replace-tag, the old tag is removed and the --tags are added on each dataset.
 *
 * Usage:
 *   node cli.js bulk-add-dataset-tags --file "datasets.csv" --tags "tag1,tag2"
 *   node cli.js bulk-add-dataset-tags --file "datasets.csv" --column "My Column" --tags "tag1,tag2"
 *   node cli.js bulk-add-dataset-tags --owner-id "1234567890" --tags "tag1,tag2"
 *   node cli.js bulk-add-dataset-tags --owner-id "1234567890" --tags "tag1,tag2" --batch-size 100
 *   node cli.js bulk-add-dataset-tags --replace-tag "Old Tag" --tags "New Tag" --dry-run
 *   node cli.js bulk-add-dataset-tags --replace-tag "Old Tag" --tags "New Tag" --file "datasets.csv"
 *   node cli.js bulk-add-dataset-tags --retry-errors
 *
 * Options:
 *   --file, -f    Path to a CSV file containing dataset IDs
 *   --column, -c  CSV column name containing dataset IDs (default: "DataSet ID")
 *   --owner-id    Domo user ID whose owned datasets will be tagged
 *   --tags, -t    Comma-separated list of tags to apply
 *   --replace-tag Tag to remove from each dataset while adding --tags
 *   --dry-run     Replace mode only: show the before/after tags without changing anything
 *   --batch-size  Number of datasets per API call (default: 50)
 *   --retry-errors [file]  Retry the failed and unreached datasets of a run (default: latest run log)
 *   --max-age <hours>      Allow a source log older than 24 hours
 */

const { api, resolveIds, createLogger, loadSource, printSource, confirmSource, showHelp } = require('../lib');
const argv = require('minimist')(process.argv.slice(2), { boolean: ['dry-run'] });

const COMMAND = 'bulk-add-dataset-tags';
const SEARCH_PAGE_SIZE = 100;
const SELECTION_FLAGS = [
	'file',
	'f',
	'column',
	'c',
	'filter-column',
	'filter-value',
	'dataset-id',
	'dataset-ids',
	'owner-id',
	'o',
	'tags',
	't',
	'replace-tag'
];

const HELP_TEXT = `Usage:
  node cli.js bulk-add-dataset-tags --file "datasets.csv" --tags "tag1,tag2"
  node cli.js bulk-add-dataset-tags --file "datasets.csv" --column "My Column" --tags "tag1,tag2"
  node cli.js bulk-add-dataset-tags --owner-id "1234567890" --tags "tag1,tag2"
  node cli.js bulk-add-dataset-tags --owner-id "1234567890" --tags "tag1,tag2" --batch-size 100
  node cli.js bulk-add-dataset-tags --replace-tag "Old Tag" --tags "New Tag" --dry-run
  node cli.js bulk-add-dataset-tags --replace-tag "Old Tag" --tags "New Tag" --file "datasets.csv"
  node cli.js bulk-add-dataset-tags --retry-errors

Options:
  --file        Path to a CSV file containing dataset IDs
  --column      CSV column name containing dataset IDs (default: "DataSet ID")
  --owner-id    Domo user ID whose owned datasets will be tagged
  --tags        Comma-separated list of tags to apply
  --batch-size  Number of datasets per API call (default: 50, ignored with --replace-tag)

Replacing a tag:
  --replace-tag <tag>  Remove this tag from each dataset and add --tags in its place.
                       Without --file or --owner-id, targets every dataset that has the tag.
                       The match is exact (case-sensitive).
  --dry-run            Show each dataset's before/after tags without changing anything

Retrying an earlier run (reuses the log's tags and replace-tag):
  --retry-errors [file]  Retry the failed and unreached items of a run (default: the latest run log)
  --max-age <hours>      Allow a source log older than 24 hours`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchDatasetIdsByOwner(ownerId) {
	const body = [{ id: ownerId.toString(), type: 'USER' }];

	const result = await api.post('/data/ui/v3/datasources/ownedBy', body);

	if (result && result.length > 0 && result[0].dataSourceIds) {
		return result[0].dataSourceIds;
	}
	return [];
}

async function fetchDatasetIdsByTag(tag) {
	const ids = new Set();
	let offset = 0;
	while (true) {
		const res = await api.post('/search/v1/query', {
			count: SEARCH_PAGE_SIZE,
			offset,
			combineResults: false,
			hideSearchObjects: false,
			query: '**',
			filters: [{ filterType: 'term', field: 'tag_facet', value: tag, not: false }],
			facetValuesToInclude: [],
			queryProfile: 'GLOBAL',
			entityList: [['dataset']]
		});
		const page = (res && res.searchResultsMap && res.searchResultsMap.dataset) || [];
		for (const ds of page) ids.add(ds.databaseId);
		if (page.length < SEARCH_PAGE_SIZE) break;
		offset += SEARCH_PAGE_SIZE;
		await sleep(100);
	}
	return [...ids];
}

async function bulkTagDatasets(ids, tags) {
	const body = {
		bulkItems: {
			ids,
			type: 'DATA_SOURCE'
		},
		tags
	};

	return api.post('/data/v1/ui/bulk/tag', body);
}

// The v3 datasource GET returns tags as a JSON-encoded string, not an array.
function parseTags(raw) {
	if (Array.isArray(raw)) return raw;
	if (!raw) return [];
	const parsed = JSON.parse(raw);
	return Array.isArray(parsed) ? parsed : [];
}

async function replaceDatasetTag(id, oldTag, newTags, dryRun) {
	const dataset = await api.get(`/data/v3/datasources/${id}`);
	const before = parseTags(dataset.tags);
	const after = before.filter((t) => t !== oldTag);
	for (const tag of newTags) if (!after.includes(tag)) after.push(tag);

	const changed = after.length !== before.length || after.some((t, i) => t !== before[i]);
	if (changed && !dryRun) {
		// This endpoint sets the dataset's full tag list, which is the only way to drop one.
		await api.post(`/data/ui/v3/datasources/${id}/tags`, after);
	}
	return { before, after, changed };
}

async function runBulkAdd(datasetIds, tags, batchSize, logger) {
	const totalBatches = Math.ceil(datasetIds.length / batchSize);
	console.log(`\nProcessing ${datasetIds.length} dataset(s) in ${totalBatches} batch(es)...\n`);

	let successCount = 0;
	let errorCount = 0;

	for (let i = 0; i < datasetIds.length; i += batchSize) {
		const chunk = datasetIds.slice(i, i + batchSize);
		const batchNumber = Math.floor(i / batchSize) + 1;

		console.log(`[${batchNumber}/${totalBatches}] Tagging ${chunk.length} dataset(s)...`);

		try {
			await bulkTagDatasets(chunk, tags);
			console.log(`  ✓ Batch ${batchNumber} succeeded`);
			for (const id of chunk) logger.addResult({ datasetId: id, status: 'tagged', batch: batchNumber });
			successCount += chunk.length;
		} catch (error) {
			// The bulk tag endpoint is all-or-nothing: a single invalid id (e.g. a
			// deleted dataset) rejects the whole batch. Retry each id on its own so
			// the valid ones still get tagged and the failures pinpoint the bad ids.
			console.error(`  ✗ Batch ${batchNumber} failed: ${error.message}`);
			console.log(`  Retrying ${chunk.length} dataset(s) individually...`);
			for (const id of chunk) {
				try {
					await bulkTagDatasets([id], tags);
					logger.addResult({ datasetId: id, status: 'tagged', batch: batchNumber });
					successCount += 1;
				} catch (singleError) {
					console.error(`    ✗ ${id}: ${singleError.message}`);
					logger.addResult({
						datasetId: id,
						status: 'error',
						error: singleError.message,
						batch: batchNumber
					});
					errorCount += 1;
				}
				await sleep(100);
			}
		}

		if (i + batchSize < datasetIds.length) await sleep(150);
	}

	return { tagged: successCount, errors: errorCount };
}

async function runReplace(datasetIds, oldTag, tags, dryRun, logger) {
	console.log(`\n${dryRun ? 'Planning' : 'Replacing tags on'} ${datasetIds.length} dataset(s)...\n`);

	const counts = { replaced: 0, skipped: 0, errors: 0 };
	const status = dryRun ? 'dry-run' : 'replaced';

	for (const [index, id] of datasetIds.entries()) {
		const prefix = `[${index + 1}/${datasetIds.length}] ${id}`;
		try {
			const { before, after, changed } = await replaceDatasetTag(id, oldTag, tags, dryRun);
			if (changed) {
				console.log(`${prefix}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
				logger.addResult({ datasetId: id, status, before, after });
				counts.replaced += 1;
			} else {
				console.log(`${prefix}: already up to date`);
				logger.addResult({ datasetId: id, status: 'skipped', before, after });
				counts.skipped += 1;
			}
		} catch (error) {
			console.error(`${prefix}: ✗ ${error.message}`);
			logger.addResult({ datasetId: id, status: 'error', error: error.message });
			counts.errors += 1;
		}
		await sleep(100);
	}

	return counts;
}

async function main() {
	showHelp(argv, HELP_TEXT);

	const source = loadSource(COMMAND, argv, {
		selectionFlags: SELECTION_FLAGS,
		modes: ['retry-errors'],
		toEntries: (row) => (row.datasetId == null ? null : String(row.datasetId))
	});

	const file = argv.file || argv.f;
	const ownerId = argv['owner-id'] || argv.o;
	const tagsRaw = source ? (source.meta.tags || []).join(',') : argv.tags || argv.t;
	const replaceTagRaw = source ? source.meta.replaceTag : argv['replace-tag'];
	const replaceTag = replaceTagRaw == null ? null : String(replaceTagRaw).trim();
	const dryRun = !source && argv['dry-run'] === true;
	const batchSize = parseInt(argv['batch-size'] || argv.b || '50', 10);

	if (replaceTagRaw === true || replaceTag === '') {
		console.error('Error: --replace-tag needs the tag to remove\n');
		console.error(HELP_TEXT);
		process.exit(1);
	}

	if (!source && !file && !ownerId && !replaceTag) {
		console.error('Error: Either --file or --owner-id is required\n');
		console.error(HELP_TEXT);
		process.exit(1);
	}

	if (file && ownerId) {
		console.error('Error: Specify --file or --owner-id, not both\n');
		console.error(HELP_TEXT);
		process.exit(1);
	}

	if (dryRun && !replaceTag) {
		console.error('Error: --dry-run is only supported with --replace-tag\n');
		console.error(HELP_TEXT);
		process.exit(1);
	}

	if (!tagsRaw) {
		console.error('Error: --tags parameter is required\n');
		console.error(HELP_TEXT);
		process.exit(1);
	}

	const tags = String(tagsRaw)
		.split(',')
		.map((t) => t.trim())
		.filter(Boolean);

	if (tags.length === 0) {
		console.error('Error: --tags must contain at least one non-empty tag');
		process.exit(1);
	}

	if (replaceTag && tags.includes(replaceTag)) {
		console.error('Error: --tags must not include the --replace-tag tag');
		process.exit(1);
	}

	const title = replaceTag ? 'Bulk Replace Dataset Tag' : 'Bulk Add Dataset Tags';
	console.log(title);
	console.log('========================\n');

	let datasetIds = [];
	let mode;

	if (source) {
		mode = source.meta.mode;
		datasetIds = source.entries;
		console.log(`Mode:       Retry (${mode})`);
		printSource(source);
	} else if (file) {
		mode = 'file';
		const { ids } = resolveIds(argv, {
			name: 'dataset',
			columnDefault: 'DataSet ID'
		});
		datasetIds = ids;

		console.log(`Mode:       CSV file`);
		console.log(`File:       ${file}`);
		console.log(`Column:     ${argv.column || argv.c || 'DataSet ID'}`);
	} else if (ownerId) {
		mode = 'owner';
		console.log(`Mode:       Owner lookup`);
		console.log(`Owner ID:   ${ownerId}`);

		console.log('\nFetching datasets owned by user...');
		datasetIds = await fetchDatasetIdsByOwner(ownerId);
	} else {
		mode = 'tag';
		console.log(`Mode:       Tag lookup`);

		console.log(`\nSearching for datasets tagged "${replaceTag}"...`);
		datasetIds = await fetchDatasetIdsByTag(replaceTag);
	}

	if (datasetIds.length === 0) {
		console.log(source ? 'The source log has nothing left to retry.' : '\nNo datasets found. Nothing to do.');
		process.exit(0);
	}

	if (replaceTag) console.log(`Remove:     ${JSON.stringify(replaceTag)}`);
	console.log(`${(replaceTag ? 'Add:' : 'Tags:').padEnd(12)}${JSON.stringify(tags)}`);
	if (!replaceTag) console.log(`Batch Size: ${batchSize}`);
	console.log(`Datasets:   ${datasetIds.length}`);
	if (dryRun) console.log('Dry run:    no changes will be made');

	if (source && !(await confirmSource(`\nRetry ${datasetIds.length} dataset(s)? (yes/no): `, argv))) {
		console.log('Cancelled.');
		process.exit(0);
	}

	const runMeta = replaceTag ? { mode, tags, replaceTag } : { mode, tags, batchSize };
	const logger = createLogger(COMMAND, { source, dryRun, runMeta });
	logger.beginExecution(
		datasetIds.map((datasetId) => ({ datasetId })),
		(entry) => String(entry.datasetId)
	);

	const counts = replaceTag
		? await runReplace(datasetIds, replaceTag, tags, dryRun, logger)
		: await runBulkAdd(datasetIds, tags, batchSize, logger);

	console.log('\n=== Summary ===');
	console.log(`Total datasets: ${datasetIds.length}`);
	if (replaceTag) {
		console.log(`${dryRun ? 'Would change' : 'Replaced'}: ${counts.replaced}`);
		console.log(`Already up to date: ${counts.skipped}`);
	} else {
		console.log(`Successfully tagged: ${counts.tagged}`);
	}
	console.log(`Errors: ${counts.errors}`);

	logger.writeRunLog({ total: datasetIds.length, ...counts });

	if (counts.errors > 0) {
		console.error(`\nSome datasets failed. Run "node cli.js ${COMMAND} --retry-errors" to retry them.`);
		process.exit(1);
	} else if (dryRun) {
		console.log('\nDry run complete. Re-run without --dry-run to apply.');
	} else {
		console.log(`\nAll datasets ${replaceTag ? 'updated' : 'tagged'} successfully!`);
	}
}

process.on('uncaughtException', (error) => {
	console.error('Error:', error.message);
	process.exit(1);
});

main();
