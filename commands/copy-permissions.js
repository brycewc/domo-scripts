/**
 * Copy the user and group sharing of one account or dataset onto one or more others of the same type
 *
 * Two modes:
 *   add      (default) Grant every user/group on the source to each target. A
 *            principal already on the target is only raised to the source's
 *            level, never lowered.
 *   replace  Make each target's sharing match the source: principals on the
 *            target are set to the source's level (lowered if needed) and
 *            principals not on the source are removed. Anyone who is an OWNER
 *            of the target is left untouched.
 *
 * A dataset has a single owner, so the source dataset's owner is granted
 * CO_OWNER on each target dataset.
 *
 * Usage:
 *   node cli.js copy-permissions --type account --source 11428 --target 12250
 *   node cli.js copy-permissions --type account --source 11428 --targets "12250,12251" --mode replace --dry-run
 *   node cli.js copy-permissions --type dataset --source "<datasetId>" --file "datasets.csv" --column "DataSet ID"
 *   node cli.js copy-permissions --retry-errors
 *
 * Options:
 *   --type              account or dataset (required)
 *   --source            ID whose permissions are copied (required)
 *   --target            Single target ID (enables debug logging)
 *   --targets           Comma-separated target IDs
 *   --file, -f          CSV file with target IDs
 *   --column, -c        CSV column with IDs (default: "accountId" or "datasetId")
 *   --filter-column     CSV column to filter on
 *   --filter-value      Value the filter-column must equal
 *   --mode              add (default) or replace
 *   --dry-run           Preview changes without applying them
 *   --yes, -y           Skip the confirmation prompt
 *   --retry-errors [file] Retry the failed and unreached changes of a run (default: latest run)
 *   --max-age <hours>   Allow a source log older than 24 hours
 */

const { api, config, resolveIds, createLogger, loadSource, printSource, confirmSource, showHelp } = require('../lib');
const argv = require('minimist')(process.argv.slice(2));

const COMMAND = 'copy-permissions';
const MODES = ['add', 'replace'];
const SELECTION_FLAGS = [
	'type',
	'source',
	'target',
	'targets',
	'file',
	'f',
	'column',
	'c',
	'filter-column',
	'filter-value',
	'mode',
	'dry-run'
];
const BATCH_SIZE = 50;
const LEVEL_RANK = { NONE: 0, CAN_VIEW: 1, CAN_SHARE: 2, CAN_EDIT: 3, CAN_WRITE: 3, CO_OWNER: 4, OWNER: 5 };

const OBJECT_TYPES = {
	account: {
		label: 'Account',
		columnDefault: 'accountId',
		copyLevel: (level) => level,
		async getAccess(id) {
			const result = await api.get(`/data/v2/accounts/share/${id}`);
			return (result && result.list) || [];
		},
		// The account share endpoint takes one principal on one account per call.
		buildBatches(changes) {
			return changes.map((change) => ({
				label: `Account ${change.targetId}: ${describeChange(change)}`,
				changes: [change],
				async run() {
					await api.put(`/data/v2/accounts/share/${change.targetId}`, {
						type: change.type,
						id: Number(change.id),
						accessLevel: change.accessLevel
					});
					return {};
				}
			}));
		}
	},
	dataset: {
		label: 'Dataset',
		columnDefault: 'datasetId',
		copyLevel: (level) => (level === 'OWNER' ? 'CO_OWNER' : level),
		async getAccess(id) {
			const result = await api.get(`/data/v3/datasources/${id}/permissions`);
			return (result && result.list) || [];
		},
		buildBatches(changes) {
			const grants = changes.filter((c) => c.action !== 'remove');
			const removals = changes.filter((c) => c.action === 'remove');
			return [...buildDatasetBatches(grants), ...buildDatasetBatches(removals)];
		}
	}
};

// Every permission in a bulk/share call is applied to every dataset in it, so
// only permissions headed to the exact same set of datasets can share a call.
function buildDatasetBatches(changes) {
	const byPermission = new Map();
	for (const change of changes) {
		const key = `${change.type}:${change.id}:${change.accessLevel}`;
		if (!byPermission.has(key)) {
			byPermission.set(key, {
				permission: { accessLevel: change.accessLevel, id: String(change.id), type: change.type },
				byTarget: new Map()
			});
		}
		byPermission.get(key).byTarget.set(String(change.targetId), change);
	}

	const byTargetSet = new Map();
	for (const entry of byPermission.values()) {
		const targetKey = [...entry.byTarget.keys()].sort().join(',');
		if (!byTargetSet.has(targetKey)) byTargetSet.set(targetKey, []);
		byTargetSet.get(targetKey).push(entry);
	}

	const batches = [];
	for (const [targetKey, entries] of byTargetSet) {
		const targetIds = targetKey.split(',');
		for (let t = 0; t < targetIds.length; t += BATCH_SIZE) {
			const ids = targetIds.slice(t, t + BATCH_SIZE);
			for (let p = 0; p < entries.length; p += BATCH_SIZE) {
				const group = entries.slice(p, p + BATCH_SIZE);
				const permissions = group.map((e) => e.permission);
				const action = permissions[0].accessLevel === 'NONE' ? 'remove' : 'share';
				batches.push({
					label: `${action} ${permissions.length} user(s)/group(s) on ${ids.length} dataset(s)`,
					changes: group.flatMap((e) => ids.map((id) => e.byTarget.get(id))),
					async run() {
						const result = await api.post('/data/v1/ui/bulk/share', {
							bulkItems: { ids, type: 'DATA_SOURCE' },
							dataSourceShareEntity: {
								permissions,
								sendEmail: false,
								message: 'Copying permissions from script.'
							}
						});
						return (result && result.failed) || {};
					}
				});
			}
		}
	}
	return batches;
}

const HELP_TEXT = `Usage: node cli.js copy-permissions --type <account|dataset> --source <id> [targets] [options]

Copies the user and group sharing of one account or dataset onto one or more
targets of the same type.

Targets (one required):
  --target <id>            Single target ID (enables debug logging)
  --targets <ids>          Comma-separated target IDs
  --file, -f               CSV file with target IDs
  --column, -c             CSV column with IDs (default: "accountId" or "datasetId")
  --filter-column          CSV column to filter on
  --filter-value           Value the filter-column must equal

Options:
  --type <type>            account or dataset (required)
  --source <id>            Account or dataset whose permissions are copied (required)
  --mode <mode>            add (default): grant every source user/group to the target,
                           raising existing access to the source level but never lowering it.
                           replace: make the target match the source, lowering access where
                           needed and removing users/groups not on the source. Target owners
                           are always kept as they are.
  --dry-run                Preview changes without applying them
  --yes, -y                Skip the confirmation prompt

A dataset has a single owner, so the source dataset's owner is granted CO_OWNER
on each target dataset.

Reusing an earlier run:
  --retry-errors [file]    Retry the failed and unreached changes of a run (default: the latest run log)
  --max-age <hours>        Allow a source log older than 24 hours`;

function keyOf(entry) {
	return `${entry.targetId}:${entry.type}:${entry.id}`;
}

function planChanges(targetId, sourceList, targetList, mode, copyLevel) {
	const changes = [];
	const removals = [];
	const sourceKeys = new Set(sourceList.map((p) => `${p.type}:${p.id}`));
	const targetByKey = new Map(targetList.map((p) => [`${p.type}:${p.id}`, p]));

	for (const principal of sourceList) {
		const accessLevel = copyLevel(principal.accessLevel);
		const existing = targetByKey.get(`${principal.type}:${principal.id}`);
		const currentLevel = existing ? existing.accessLevel : null;
		if (currentLevel === accessLevel) continue;
		if (currentLevel === 'OWNER') continue;
		if (mode === 'add' && currentLevel && LEVEL_RANK[currentLevel] >= LEVEL_RANK[accessLevel]) continue;

		let action = 'grant';
		if (currentLevel) {
			action = LEVEL_RANK[accessLevel] > LEVEL_RANK[currentLevel] ? 'raise' : 'lower';
		}
		changes.push({
			targetId,
			type: principal.type,
			id: principal.id,
			name: principal.name,
			action,
			previousLevel: currentLevel,
			accessLevel
		});
	}

	if (mode === 'replace') {
		for (const principal of targetList) {
			if (sourceKeys.has(`${principal.type}:${principal.id}`)) continue;
			if (principal.accessLevel === 'OWNER') continue;
			removals.push({
				targetId,
				type: principal.type,
				id: principal.id,
				name: principal.name,
				action: 'remove',
				previousLevel: principal.accessLevel,
				accessLevel: 'NONE'
			});
		}
	}

	// Removals go last so a removal never runs before the grants it could block.
	return changes.concat(removals);
}

function describeChange(change) {
	const who = `${change.type} ${change.id} (${change.name || 'unknown'})`;
	if (change.action === 'grant') return `grant ${change.accessLevel} to ${who}`;
	if (change.action === 'remove') return `remove ${who} (was ${change.previousLevel})`;
	return `${change.action} ${who} from ${change.previousLevel} to ${change.accessLevel}`;
}

async function main() {
	showHelp(argv, HELP_TEXT);

	const source = loadSource(COMMAND, argv, { selectionFlags: SELECTION_FLAGS, modes: ['retry-errors'] });

	let objectType;
	let sourceId;
	let mode;
	let dryRun;
	let targetIds;
	let debugMode = false;

	if (source) {
		({ objectType, sourceId, mode } = source.meta);
		dryRun = false;
		targetIds = [...new Set(source.entries.map((e) => String(e.targetId)))];
	} else {
		objectType = String(argv.type || '').toLowerCase();
		if (!OBJECT_TYPES[objectType]) {
			console.error(`Error: --type must be one of ${Object.keys(OBJECT_TYPES).join(', ')}`);
			process.exit(1);
		}
		sourceId = argv.source != null ? String(argv.source) : null;
		if (!sourceId) {
			console.error('Error: --source is required');
			process.exit(1);
		}
		mode = String(argv.mode || 'add').toLowerCase();
		if (!MODES.includes(mode)) {
			console.error(`Error: --mode must be one of ${MODES.join(', ')}, got "${argv.mode}"`);
			process.exit(1);
		}
		dryRun = argv['dry-run'] || false;
		({ ids: targetIds, debugMode } = resolveIds(argv, {
			name: 'target',
			idFlag: 'target',
			idsFlag: 'targets',
			columnDefault: OBJECT_TYPES[objectType].columnDefault
		}));
		targetIds = [...new Set(targetIds.map(String))].filter((id) => {
			if (id !== sourceId) return true;
			console.log(`Skipping target ${id}: it is the source.`);
			return false;
		});
	}

	const handler = OBJECT_TYPES[objectType];
	const label = handler.label;

	const logger = createLogger(COMMAND, {
		debugMode,
		dryRun,
		source,
		runMeta: {
			objectType,
			sourceId,
			mode,
			file: argv.file || argv.f || null,
			targetIds
		}
	});

	console.log('Copy Permissions');
	console.log('================\n');
	if (dryRun) console.log('DRY RUN (no changes will be made)\n');
	console.log(`Instance:  ${config.instanceUrl}`);
	console.log(`Type:      ${objectType}`);
	console.log(`Source:    ${sourceId}`);
	console.log(`Mode:      ${mode}`);
	console.log(`Targets:   ${targetIds.length}\n`);

	let changes = [];
	let discoverErrors = 0;

	if (source) {
		printSource(source);
		changes = source.entries;
	} else {
		const sourceList = await handler.getAccess(sourceId);
		console.log(`Source ${objectType} ${sourceId} is shared with ${sourceList.length} user(s)/group(s)\n`);

		for (let i = 0; i < targetIds.length; i++) {
			const targetId = targetIds[i];
			console.log(`[${i + 1}/${targetIds.length}] ${label} ${targetId}`);
			try {
				const targetList = await handler.getAccess(targetId);
				const planned = planChanges(targetId, sourceList, targetList, mode, handler.copyLevel);
				if (planned.length === 0) {
					console.log('  Already matches, nothing to change');
					logger.addResult({ targetId, status: 'skipped', reason: 'no changes' });
				}
				for (const change of planned) console.log(`  ${describeChange(change)}`);
				changes.push(...planned);
				if (debugMode) {
					logger.writeDebugLog(`${objectType}_${targetId}`, {
						objectType,
						sourceId,
						mode,
						sourceList,
						targetList,
						planned
					});
				}
			} catch (error) {
				console.error(`  ✗ Could not read sharing: ${error.message}`);
				logger.addResult({ targetId, status: 'error', phase: 'discover', error: error.message });
				discoverErrors++;
			}
			if (i < targetIds.length - 1) await new Promise((r) => setTimeout(r, 150));
		}
		console.log();
	}

	if (changes.length === 0) {
		console.log('No permission changes to make.');
		logger.writeRunLog({ total: 0, applied: 0, errors: discoverErrors });
		process.exit(discoverErrors > 0 ? 1 : 0);
	}

	const batches = handler.buildBatches(changes);

	if (dryRun) {
		for (const change of changes) logger.addResult({ ...change, status: 'dry-run' });
		logger.writeRunLog({ total: changes.length, applied: 0, errors: discoverErrors });
		console.log(`Dry run complete. ${changes.length} change(s) would be made in ${batches.length} API call(s).`);
		process.exit(discoverErrors > 0 ? 1 : 0);
	}

	const targetCount = new Set(changes.map((c) => c.targetId)).size;
	if (
		!(await confirmSource(
			`Apply ${changes.length} permission change(s) to ${targetCount} ${objectType}(s) in ${batches.length} API call(s)? (yes/no): `,
			argv
		))
	) {
		console.log('Cancelled. No changes were made.');
		process.exit(0);
	}

	console.log();
	logger.beginExecution(changes, keyOf);

	let successCount = 0;
	let errorCount = 0;

	for (let i = 0; i < batches.length; i++) {
		const batch = batches[i];
		const line = `[${i + 1}/${batches.length}] ${batch.label}`;
		let failed;
		try {
			failed = await batch.run();
		} catch (error) {
			failed = Object.fromEntries(batch.changes.map((c) => [String(c.targetId), error.message]));
		}

		const errors = [];
		for (const change of batch.changes) {
			const reason = failed[String(change.targetId)];
			if (reason === undefined) {
				logger.addResult({ ...change, status: 'updated' });
				successCount++;
			} else {
				const message = typeof reason === 'string' ? reason : JSON.stringify(reason);
				logger.addResult({ ...change, status: 'error', error: message });
				errors.push(`  ✗ ${label} ${change.targetId}: ${describeChange(change)}: ${message}`);
				errorCount++;
			}
		}
		if (errors.length === 0) {
			console.log(`${line} ✓`);
		} else {
			console.error(`${line} ✗ ${errors.length}/${batch.changes.length} failed`);
			for (const message of errors) console.error(message);
		}
		if (i < batches.length - 1) await new Promise((r) => setTimeout(r, 150));
	}

	console.log('\n=== Summary ===');
	console.log(`Changes:    ${changes.length}`);
	console.log(`Applied:    ${successCount}`);
	console.log(`Errors:     ${errorCount + discoverErrors}`);

	logger.writeRunLog({ total: changes.length, applied: successCount, errors: errorCount + discoverErrors });

	if (errorCount + discoverErrors > 0) {
		console.error(`\nSome changes failed. Run "node cli.js ${COMMAND} --retry-errors" to retry them.`);
		process.exit(1);
	}
}

main().catch((err) => {
	console.error('Error:', err.message || err);
	process.exit(1);
});
