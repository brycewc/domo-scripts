const SYSTEM_FIELDS = [
	'id',
	'valid',
	'invalidExecutionId',
	'accounts',
	'accountTemplate',
	'schemaDefinition',
	'lastExecution',
	'lastSuccessfulExecution',
	'currentExecution',
	'currentExecutionState',
	'createdAt',
	'createdBy',
	'modifiedAt',
	'modifiedBy',
	'inactiveScheduleCode'
];

const MANUAL_SCHEDULE = JSON.stringify({ type: 'MANUAL', timezone: 'UTC' });

const isWebform = (stream) => Boolean(stream.dataProvider && stream.dataProvider.key === 'webform');

// `source` is a GET /data/v1/streams/{id}?fields=all response; a null accountId drops the account.
function buildStreamCreateBody(source, { accountId, datasetName }) {
	const body = JSON.parse(JSON.stringify(source));
	for (const field of SYSTEM_FIELDS) delete body[field];
	// Connectors derive their schema; a webform has none to derive, so the create must carry it.
	if (isWebform(source) && source.schemaDefinition) {
		body.schemaDefinition = {
			columns: (source.schemaDefinition.columns || []).map(({ name, type }) => ({ name, type }))
		};
	}
	if (body.dataProvider) {
		body.dataProvider = { id: body.dataProvider.id, key: body.dataProvider.key };
	}
	if (accountId != null) body.account = { id: accountId };
	else delete body.account;
	body.dataSource = { name: datasetName, description: '' };
	if (Array.isArray(body.configuration)) {
		for (const entry of body.configuration) delete entry.streamId;
	}
	return body;
}

function setManualSchedule(body) {
	body.scheduleState = 'MANUAL';
	body.scheduleExpression = null;
	body.advancedScheduleJson = MANUAL_SCHEDULE;
}

async function copyWebformData(sourceApi, targetApi, sourceDatasetId, targetStreamId, name) {
	const grid = await sourceApi.get(`/data/v2/webforms/${sourceDatasetId}/grid`);
	const rows = grid.data || [];
	await targetApi.put(`/data/v2/webforms/${targetStreamId}`, {
		cloudId: null,
		columns: grid.headers || [],
		name,
		rows
	});
	return rows.length;
}

module.exports = { buildStreamCreateBody, copyWebformData, isWebform, setManualSchedule };
