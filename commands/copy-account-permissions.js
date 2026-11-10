/**
 * Copy the user and group sharing of one account onto one or more other accounts
 *
 * Two modes:
 *   add      (default) Grant every user/group on the source account to each
 *            target. A principal already on the target is only raised to the
 *            source's level, never lowered.
 *   replace  Make each target's sharing match the source: principals on the
 *            target are set to the source's level (lowered if needed) and
 *            principals not on the source are removed. Anyone who is an OWNER
 *            of the target is left untouched.
 *
 * Usage:
 *   node cli.js copy-account-permissions --source-account 11428 --target-account 12250
 *   node cli.js copy-account-permissions --source-account 11428 --target-accounts "12250,12251" --mode replace --dry-run
 *   node cli.js copy-account-permissions --source-account 11428 --file "accounts.csv" --column "Account ID"
 *   node cli.js copy-account-permissions --retry-errors
 *
 * Options:
 *   --source-account    Account ID whose permissions are copied (required)
 *   --target-account    Single target account ID (enables debug logging)
 *   --target-accounts   Comma-separated target account IDs
 *   --file, -f          CSV file with target account IDs
 *   --column, -c        CSV column with IDs (default: "accountId")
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

const COMMAND = 'copy-account-permissions';
const MODES = ['add', 'replace'];
const SELECTION_FLAGS = [
	'source-account',
	'target-account',
	'target-accounts',
	'file',
	'f',
	'column',
	'c',
	'filter-column',
	'filter-value',
	'mode',
	'dry-run'
];
const LEVEL_RANK = { NONE: 0, CAN_VIEW: 1, CAN_SHARE: 2, CAN_EDIT: 3, CAN_WRITE: 3, OWNER: 4 };

const HELP_TEXT = `Usage: node cli.js copy-account-permissions --source-account <id> [targets] [options]

Copies the user and group sharing of one account onto one or more target accounts.

Targets (one required):
  --target-account <id>    Single target account ID (enables debug logging)
  --target-accounts <ids>  Comma-separated target account IDs
  --file, -f               CSV file with target account IDs
  --column, -c             CSV column with IDs (default: "accountId")
  --filter-column          CSV column to filter on
  --filter-value           Value the filter-column must equal

Options:
  --source-account <id>    Account whose permissions are copied (required)
  --mode <mode>            add (default): grant every source user/group to the target,
                           raising existing access to the source level but never lowering it.
                           replace: make the target match the source, lowering access where
                           needed and removing users/groups not on the source. Target owners
                           are always kept as they are.
  --dry-run                Preview changes without applying them
  --yes, -y                Skip the confirmation prompt

Reusing an earlier run:
  --retry-errors [file]    Retry the failed and unreached changes of a run (default: the latest run log)
  --max-age <hours>        Allow a source log older than 24 hours`;

function keyOf(entry) {
	return `${entry.targetAccountId}:${entry.type}:${entry.id}`;
}

async function getAccess(accountId) {
	const result = await api.get(`/data/v2/accounts/share/${accountId}`);
	return (result && result.list) || [];
}

function planChanges(targetAccountId, sourceList, targetList, mode) {
	const changes = [];
	const removals = [];
	const sourceKeys = new Set(sourceList.map((p) => `${p.type}:${p.id}`));
	const targetByKey = new Map(targetList.map((p) => [`${p.type}:${p.id}`, p]));

	for (const principal of sourceList) {
		const existing = targetByKey.get(`${principal.type}:${principal.id}`);
		const currentLevel = existing ? existing.accessLevel : null;
		if (currentLevel === principal.accessLevel) continue;
		if (currentLevel === 'OWNER') continue;
		if (mode === 'add' && currentLevel && LEVEL_RANK[currentLevel] >= LEVEL_RANK[principal.accessLevel]) continue;

		let action = 'grant';
		if (currentLevel) {
			action = LEVEL_RANK[principal.accessLevel] > LEVEL_RANK[currentLevel] ? 'raise' : 'lower';
		}
		changes.push({
			targetAccountId,
			type: principal.type,
			id: principal.id,
			name: principal.name,
			action,
			previousLevel: currentLevel,
			accessLevel: principal.accessLevel
		});
	}

	if (mode === 'replace') {
		for (const principal of targetList) {
			if (sourceKeys.has(`${principal.type}:${principal.id}`)) continue;
			if (principal.accessLevel === 'OWNER') continue;
			removals.push({
				targetAccountId,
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

	let sourceAccountId;
	let mode;
	let dryRun;
	let targetIds;
	let debugMode = false;

	if (source) {
		({ sourceAccountId, mode } = source.meta);
		dryRun = false;
		targetIds = [...new Set(source.entries.map((e) => String(e.targetAccountId)))];
	} else {
		sourceAccountId = argv['source-account'] != null ? String(argv['source-account']) : null;
		if (!sourceAccountId) {
			console.error('Error: --source-account is required');
			process.exit(1);
		}
		mode = String(argv.mode || 'add').toLowerCase();
		if (!MODES.includes(mode)) {
			console.error(`Error: --mode must be one of ${MODES.join(', ')}, got "${argv.mode}"`);
			process.exit(1);
		}
		dryRun = argv['dry-run'] || false;
		({ ids: targetIds, debugMode } = resolveIds(argv, {
			name: 'target-account',
			idFlag: 'target-account',
			idsFlag: 'target-accounts',
			columnDefault: 'accountId'
		}));
		targetIds = [...new Set(targetIds.map(String))].filter((id) => {
			if (id !== sourceAccountId) return true;
			console.log(`Skipping target ${id}: it is the source account.`);
			return false;
		});
	}

	const logger = createLogger(COMMAND, {
		debugMode,
		dryRun,
		source,
		runMeta: {
			sourceAccountId,
			mode,
			file: argv.file || argv.f || null,
			targetAccountIds: targetIds
		}
	});

	console.log('Copy Account Permissions');
	console.log('========================\n');
	if (dryRun) console.log('DRY RUN (no changes will be made)\n');
	console.log(`Instance:        ${config.instanceUrl}`);
	console.log(`Source account:  ${sourceAccountId}`);
	console.log(`Mode:            ${mode}`);
	console.log(`Target accounts: ${targetIds.length}\n`);

	let changes = [];
	let discoverErrors = 0;

	if (source) {
		printSource(source);
		changes = source.entries;
	} else {
		const sourceList = await getAccess(sourceAccountId);
		console.log(`Source account ${sourceAccountId} is shared with ${sourceList.length} user(s)/group(s)\n`);

		for (let i = 0; i < targetIds.length; i++) {
			const targetAccountId = targetIds[i];
			console.log(`[${i + 1}/${targetIds.length}] Account ${targetAccountId}`);
			try {
				const targetList = await getAccess(targetAccountId);
				const planned = planChanges(targetAccountId, sourceList, targetList, mode);
				if (planned.length === 0) {
					console.log('  Already matches, nothing to change');
					logger.addResult({ targetAccountId, status: 'skipped', reason: 'no changes' });
				}
				for (const change of planned) console.log(`  ${describeChange(change)}`);
				changes.push(...planned);
				if (debugMode) {
					logger.writeDebugLog(`account_${targetAccountId}`, { sourceAccountId, mode, sourceList, targetList, planned });
				}
			} catch (error) {
				console.error(`  ✗ Could not read sharing: ${error.message}`);
				logger.addResult({ targetAccountId, status: 'error', phase: 'discover', error: error.message });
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

	if (dryRun) {
		for (const change of changes) logger.addResult({ ...change, status: 'dry-run' });
		logger.writeRunLog({ total: changes.length, applied: 0, errors: discoverErrors });
		console.log(`Dry run complete. ${changes.length} change(s) would be made.`);
		process.exit(discoverErrors > 0 ? 1 : 0);
	}

	const targetCount = new Set(changes.map((c) => c.targetAccountId)).size;
	if (!(await confirmSource(`Apply ${changes.length} permission change(s) to ${targetCount} account(s)? (yes/no): `, argv))) {
		console.log('Cancelled. No changes were made.');
		process.exit(0);
	}

	console.log();
	logger.beginExecution(changes, keyOf);

	let successCount = 0;
	let errorCount = 0;

	for (let i = 0; i < changes.length; i++) {
		const change = changes[i];
		const label = `[${i + 1}/${changes.length}] Account ${change.targetAccountId}: ${describeChange(change)}`;
		try {
			await api.put(`/data/v2/accounts/share/${change.targetAccountId}`, {
				type: change.type,
				id: Number(change.id),
				accessLevel: change.accessLevel
			});
			console.log(`${label} ✓`);
			logger.addResult({ ...change, status: 'updated' });
			successCount++;
		} catch (error) {
			console.error(`${label} ✗ ${error.message}`);
			logger.addResult({ ...change, status: 'error', error: error.message });
			errorCount++;
		}
		if (i < changes.length - 1) await new Promise((r) => setTimeout(r, 150));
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
